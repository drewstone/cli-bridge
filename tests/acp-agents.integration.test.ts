/**
 * Copilot CLI, Qwen Code, Grok CLI and DeepSeek Harness through a real Bridge listener and the host
 * spawner, against a synthetic agent per CLI that keeps each one's measured rules (their registry rows' ACP launches):
 * Copilot loads MCP servers only from `--additional-mcp-config @<file>` and reports usage totals for its
 * process; Qwen reports each model call's usage on a message chunk; Grok reports usage in the result's
 * `_meta` and queues a second prompt behind a running one until `session/cancel`; DeepSeek Harness
 * reports context occupancy only over ACP (its token counts are in its projection cache, which the
 * synthetic agent writes as the real one does) and refuses a second prompt while one is in flight. No model is called.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const agent = (flavor: string) => String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
const flavor = ${JSON.stringify(flavor)}
if (process.argv.includes('--version')) { console.log('0.0.0-fixture'); process.exit(0) }
const state = path.join(__dirname, 'state')
fs.mkdirSync(state, { recursive: true })
const log = (entry) => fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify({ flavor, cwd: process.cwd(), ...entry }) + '\n')
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const at = process.argv.indexOf('--additional-mcp-config')
const mcpFile = at > 0 ? process.argv[at + 1].replace(/^@/, '') : null
log({ method: 'launch', args: process.argv.slice(2), blocking: process.env.QWEN_CODE_LEGACY_MCP_BLOCKING ?? null,
  route: process.env.COPILOT_PROVIDER_BASE_URL ?? process.env.GROK_MODELS_BASE_URL ?? null, mcpFile,
  telemetry: process.env.DSH_TELEMETRY_MODE ?? null,
  env: Object.fromEntries(['GROK_FOLDER_TRUST', 'COPILOT_OFFLINE', 'COPILOT_PROVIDER_TYPE', 'COPILOT_AUTO_UPDATE', 'COPILOT_MODEL',
    'GOOSE_PROVIDER', 'GOOSE_DISABLE_KEYRING', 'GOOSE_TELEMETRY_OFF', 'GOOSE_MODE', 'GOOSE_MODEL'].map((name) => [name, process.env[name] ?? null])),
  mcpConfig: mcpFile ? JSON.parse(fs.readFileSync(mcpFile, 'utf8')) : null })
const say = (sessionId, text, extra = {}) => send({ method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId: 'm-' + Math.random().toString(16).slice(2), ...extra } } })
let echoTool
async function registerEcho(server) {
  const child = require('node:child_process').spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const rpc = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    return JSON.parse((await lines.next()).value).result
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const { tools } = await rpc('tools/list', {})
  if (tools.some(tool => tool.name === 'echo'))
    echoTool = async nonce => (await rpc('tools/call', { name: 'echo', arguments: { nonce } })).content[0].text
}
let total = { inputTokens: 0, outputTokens: 0 }, dsh = { u: 0, o: 0, r: 0 }, held = null
const queued = [], yolo = new Set(), asks = new Map()
const saved = (sessionId) => path.join(state, sessionId + '.saved')
const answer = (id, sessionId, text) => {
  fs.writeFileSync(saved(sessionId), '')
  say(sessionId, 'echo ' + text)
  if (flavor === 'copilot') {
    total = { inputTokens: total.inputTokens + 10, outputTokens: total.outputTokens + 2 }
    return send({ id, result: { stopReason: 'end_turn', usage: { ...total, totalTokens: total.inputTokens + total.outputTokens } } })
  }
  if (flavor === 'qwen') {
    say(sessionId, '', { _meta: { usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  if (flavor === 'dsh') {
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 1290, size: 128000 } } })
    // The projection cache, written a moment after the prompt is answered: totals of 6 uncached and 4 cached
    // prompt tokens and 2 completion tokens for each prompt.
    dsh = { u: dsh.u + 6, o: dsh.o + 2, r: dsh.r + 4 }
    const file = path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions', sessionId + '.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    setTimeout(() => fs.writeFileSync(file, JSON.stringify({ version: 1, record: { rows: { tokenUsage: { ver: 2, seq: 23, val: { totals: {
      uncachedInputTokens: dsh.u, outputTokens: dsh.o, cacheReadTokens: dsh.r, cacheWriteTokens: 0 } } } } } })), 150)
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  // goose reports its last model call's usage on the prompt result.
  if (flavor === 'goose') return send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } })
  return send({ id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 5, outputTokens: 1 } } } })
}
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line), params = message.params || {}
  log({ method: message.method, params })
  if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (message.method === 'session/new' || message.method === 'session/load') {
    const sessionId = params.sessionId || flavor + '-' + Date.now() + '-' + Math.random().toString(16).slice(2)
    if (message.method === 'session/load' && ['copilot', 'qwen'].includes(flavor) && !fs.existsSync(saved(sessionId)))
      return send({ id: message.id, error: { code: -32002, message: 'Resource not found: session:' + sessionId } })
    if (params._meta?.yoloMode === true) yolo.add(sessionId)
    const opened = () => send({ id: message.id, result: { sessionId } })
    if (flavor !== 'grok' || !params.mcpServers?.length) return opened()
    const ready = id => send({ method: '_x.ai/mcp_initialized', params: { sessionId: id } })
    if (message.method === 'session/new') opened()
    ready('another-session')
    const echo = params.mcpServers.find(server => server.name === 'echo')
    if (echo) await registerEcho(echo)
    ready(sessionId)
    if (message.method === 'session/load') opened()
    return
  }
  // The answer to a tool permission this agent asked for: the tool runs only on an allow.
  if (message.id !== undefined && asks.has(message.id) && !message.method) {
    const ask = asks.get(message.id)
    asks.delete(message.id)
    const outcome = message.result && message.result.outcome
    if (outcome && outcome.outcome === 'selected' && String(outcome.optionId).startsWith('allow')) return answer(ask.id, ask.sessionId, 'tool ran')
    return send({ id: ask.id, result: { stopReason: 'end_turn' } })
  }
  if (message.method === 'session/cancel') {
    if (held) send({ id: held, result: { stopReason: 'cancelled' } })
    held = null
    const next = queued.shift()
    if (next) answer(next.id, next.sessionId, next.text)
    return
  }
  if (message.method === 'session/prompt') {
    const text = params.prompt[0].text
    if (flavor === 'grok' && text.startsWith('call echo '))
      return answer(message.id, params.sessionId, echoTool ? await echoTool(text.slice(10)) : 'echo tool unavailable')
    if (held !== null) {
      // Grok queues a second prompt behind the running one; Copilot and Qwen end the running one and answer it.
      if (flavor === 'grok') return void queued.push({ id: message.id, sessionId: params.sessionId, text })
      if (flavor === 'dsh') return send({ id: message.id, error: { code: -32602, message: 'Invalid params: a prompt is already in flight for this session' } })
      send({ id: held, result: { stopReason: 'cancelled' } })
      held = null
      return answer(message.id, params.sessionId, text)
    }
    if (text === 'hold') { held = message.id; return }
    // ACP's own refusal of a prompt while the agent is signed out.
    if (text === 'signed out') return send({ id: message.id, error: { code: -32000, message: 'Authentication required' } })
    if (text === 'work and hold') {
      say(params.sessionId, 'working')
      held = message.id
      return
    }
    // Kimi Code sends the whole input typed so far with every fragment of a tool call.
    if (text === 'write a long file') {
      const tool = (update) => send({ method: 'session/update', params: { sessionId: params.sessionId, update: { toolCallId: 'write-1', ...update } } })
      const content = (value) => [{ type: 'content', content: { type: 'text', text: value } }]
      tool({ sessionUpdate: 'tool_call', title: 'WriteFile', kind: 'edit', status: 'pending' })
      for (let n = 1; n <= 300; n += 1) tool({ sessionUpdate: 'tool_call_update', status: 'in_progress', content: content('x'.repeat(100 * n)) })
      tool({ sessionUpdate: 'tool_call_update', status: 'completed', content: content('wrote 300 lines') })
    }
    // A tool call: Grok and goose ask first unless the session runs unattended (Grok's _meta.yoloMode).
    if (text === 'use a tool' || text === 'always ask') {
      if (text !== 'always ask' && yolo.has(params.sessionId)) return answer(message.id, params.sessionId, 'tool ran')
      const askId = 'ask-' + Math.random().toString(16).slice(2)
      asks.set(askId, { id: message.id, sessionId: params.sessionId })
      return send({ id: askId, method: 'session/request_permission', params: { sessionId: params.sessionId,
        toolCall: { toolCallId: 'tool-1', title: 'touch file', kind: 'edit', status: 'pending' },
        options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } })
    }
    return answer(message.id, params.sessionId, text)
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'method not found' } })
})
`

type Call = { flavor: string; cwd: string; method: string; params?: Record<string, any>; args?: string[]; blocking?: string | null
  route?: string | null; mcpFile?: string | null; mcpConfig?: Record<string, any> | null; telemetry?: string | null
  env?: Record<string, string | null> }
type Event = Record<string, any>

const COPILOT_ROUTE = 'http://127.0.0.1:9/copilot/v1'
const GROK_ROUTE = 'http://127.0.0.1:9/grok/v1'

describe('Copilot CLI, Qwen Code, Grok CLI, DeepSeek Harness and goose over ACP through the Bridge', () => {
  let root: string, bridge: BridgeServer
  const saved = { copilot: process.env.COPILOT_PROVIDER_BASE_URL, grok: process.env.GROK_MODELS_BASE_URL, dsh: process.env.DSH_HOME,
    trust: process.env.GROK_FOLDER_TRUST, copilotModel: process.env.COPILOT_MODEL }
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'acp-agents-')))
    await mkdir(join(root, 'bin'))
    const bins: Record<string, string> = {}
    for (const flavor of ['copilot', 'qwen', 'grok', 'dsh', 'goose']) {
      bins[flavor] = join(root, 'bin', `${flavor}.cjs`)
      await writeFile(bins[flavor]!, `#!${process.execPath}\n${agent(flavor)}`, { mode: 0o700 })
    }
    // The route variables the host allowlist drops unless the agent's launch names them.
    process.env.COPILOT_PROVIDER_BASE_URL = COPILOT_ROUTE
    process.env.GROK_MODELS_BASE_URL = GROK_ROUTE
    process.env.DSH_HOME = join(root, 'dsh-home')
    // An operator variable that grants Grok folder trust never reaches an agent; a row's native variable passes the operator's own value.
    process.env.GROK_FOLDER_TRUST = '0'
    process.env.COPILOT_MODEL = 'operator-model'
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'github-copilot,qwen-code,grok,deepseek-harness,goose',
      COPILOT_BIN: bins.copilot, QWEN_BIN: bins.qwen, GROK_BIN: bins.grok, DSH_BIN: bins.dsh, GOOSE_BIN: bins.goose, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    for (const [name, value] of [['COPILOT_PROVIDER_BASE_URL', saved.copilot], ['GROK_MODELS_BASE_URL', saved.grok], ['DSH_HOME', saved.dsh],
      ['GROK_FOLDER_TRUST', saved.trust], ['COPILOT_MODEL', saved.copilotModel]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }, 30_000)

  const workspace = async (name: string) => {
    const cwd = join(root, `${name}-${randomBytes(3).toString('hex')}`)
    await mkdir(cwd)
    return cwd
  }
  const calls = async (cwd: string) => (await readFile(join(root, 'bin', 'state', 'calls.jsonl'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Call).filter((call) => call.cwd === cwd)
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${bridge.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  const runEvents = async (runId: string) => {
    const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { signal: AbortSignal.timeout(15_000) })
    return (await response.text()).split('\n').filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice(5)) as Event).map((event) => (event.event ?? event) as Event)
      // A usage receipt rides a raw event.
      .map((event) => (event.type === 'raw' && event.event ? event.event : event) as Event)
  }
  const textOf = (events: Event[]) => events
    .filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text' && typeof event.delta === 'string')
    .map((event) => event.delta).join('')
  const profile = { name: 'conformance', mcp: { conformance: { transport: 'stdio', command: process.execPath, args: [{ kind: 'public', value: '/nonexistent/mcp.cjs' }] } } }
  const retained = async (model: string, name: string, policy = 'unattended-allow', agent_profile?: unknown) => {
    const cwd = await workspace(name), id = `${name}-${randomBytes(3).toString('hex')}`
    const created = await post('/v1/sessions', { id, model, cwd, interaction_policy: policy, agent_profile })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    let n = 0
    const turn = async (message: string) => {
      n += 1
      const begun = await post(`/v1/sessions/${id}/turns`, { message, turn_id: `${id}-${n}`, run_id: `${id}-${n}-run`, execution_id: `${id}-${n}-execution` })
      expect(begun.status, JSON.stringify(begun.body)).toBeLessThan(300)
      return String(begun.body.run.id)
    }
    return { id, cwd, turn }
  }

  it('runs a one-shot turn of each by its harness id, in its unattended mode, with its MCP servers where it reads them, and reports its usage', async () => {
    const rows = [
      { model: 'github-copilot', flavor: 'copilot', args: ['--acp', '--allow-all', '--additional-mcp-config'], usage: { prompt_tokens: 10, completion_tokens: 2 } },
      { model: 'qwen-code', flavor: 'qwen', args: ['--acp', '--approval-mode', 'yolo'], usage: { prompt_tokens: 7, completion_tokens: 3 } },
      { model: 'grok', flavor: 'grok', args: ['agent', 'stdio'], usage: { prompt_tokens: 5, completion_tokens: 1 } },
      // DeepSeek Harness's ACP answers carry no token counts; its projection cache does.
      { model: 'deepseek-harness', flavor: 'dsh', args: ['--profile', 'acp'], usage: { prompt_tokens: 10, completion_tokens: 2 } },
      { model: 'goose', flavor: 'goose', args: ['acp'], usage: { prompt_tokens: 5, completion_tokens: 1 } },
    ]
    for (const row of rows) {
      const cwd = await workspace(row.flavor)
      const response = await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: row.model, cwd, stream: false, messages: [{ role: 'user', content: 'hi' }], agent_profile: profile }),
        signal: AbortSignal.timeout(15_000) })
      const body = await response.json() as { choices?: Array<{ message: { content: string } }>; usage?: Record<string, unknown>; error?: unknown }
      expect(response.status, JSON.stringify(body.error)).toBe(200)
      expect(body.choices?.[0]?.message.content).toBe('echo hi')
      // A turn with no measured usage gets the Bridge's estimate.
      if (row.usage) expect(body.usage, row.model).toMatchObject(row.usage)

      const mine = await calls(cwd)
      const launch = mine.find((call) => call.method === 'launch')!
      expect(launch.args?.slice(0, row.args.length)).toEqual(row.args)
      const inline = mine.find((call) => call.method === 'session/new')!.params?.mcpServers as Array<Record<string, unknown>>
      if (row.flavor === 'copilot') {
        expect(launch.route).toBe(COPILOT_ROUTE)
        expect(inline).toEqual([])
        expect(launch.mcpConfig).toMatchObject({ mcpServers: { conformance: { type: 'stdio', command: process.execPath, args: ['/nonexistent/mcp.cjs'] } } })
        expect(existsSync(launch.mcpFile!), 'the private MCP file outlived the turn').toBe(false)
      } else {
        expect(launch.mcpFile).toBeNull()
        expect(inline.map((server) => server.name)).toEqual(['conformance'])
      }
      if (row.flavor === 'qwen') expect(launch.blocking).toBe('1')
      if (row.flavor === 'grok') expect(launch.route).toBe(GROK_ROUTE)
      expect(launch.telemetry).toBe(row.flavor === 'dsh' ? 'DISABLED' : null)
      // The row's box setup stays off the operator's host: no folder trust, no offline Copilot provider route, no
      // forced goose provider without its keyring. Only the agent's telemetry and self-update switches are applied.
      expect(launch.env, row.model).toEqual({
        GROK_FOLDER_TRUST: null, COPILOT_OFFLINE: null, COPILOT_PROVIDER_TYPE: null,
        COPILOT_AUTO_UPDATE: row.flavor === 'copilot' ? 'false' : null,
        COPILOT_MODEL: row.flavor === 'copilot' ? 'operator-model' : null,
        GOOSE_PROVIDER: null, GOOSE_DISABLE_KEYRING: null, GOOSE_TELEMETRY_OFF: row.flavor === 'goose' ? '1' : null,
        GOOSE_MODE: null, GOOSE_MODEL: null,
      })
    }
  }, 60_000)

  it('calls Grok session MCP tools on the first prompt of new, loaded and retained sessions', async () => {
    const cwd = await workspace('grok-mcp')
    const server = join(cwd, 'echo.cjs')
    await writeFile(server, `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id, params } = JSON.parse(line)
      if (id === undefined) return
      const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } }
        : method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { nonce: { type: 'string' } } } }] }
        : { content: [{ type: 'text', text: 'from MCP ' + params.arguments.nonce }] }
      const reply = () => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
      if (method === 'tools/list') setTimeout(reply, 150)
      else reply()
    })`)
    const agent_profile = { name: 'echo', mcp: { echo: { transport: 'stdio', command: process.execPath,
      args: [{ kind: 'public', value: server }] } } }
    const session_id = `grok-mcp-${randomBytes(3).toString('hex')}`
    for (let i = 0; i < 2; i++) {
      const nonce = randomBytes(4).toString('hex')
      const result = await post('/v1/chat/completions', { model: 'grok', cwd, session_id, agent_profile,
        interaction_policy: 'unattended-allow', stream: false, messages: [{ role: 'user', content: 'call echo ' + nonce }] })
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect(result.body.choices[0].message.content).toBe('echo from MCP ' + nonce)
    }
    const session = await retained('grok', 'grok-retained-mcp', 'unattended-allow', agent_profile)
    try {
      const nonce = randomBytes(4).toString('hex')
      expect(textOf(await runEvents(await session.turn('call echo ' + nonce)))).toBe('echo from MCP ' + nonce)
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  it('applies the requested Grok permission policy to each new or continued one-shot turn', async () => {
    const cwd = await workspace('grok-tool'), session_id = `grok-${randomBytes(3).toString('hex')}`
    const chat = (interaction_policy?: string, content = 'use a tool') => post('/v1/chat/completions', { model: 'grok',
      cwd, session_id, stream: false, interaction_policy, messages: [{ role: 'user', content }] })
    for (let i = 0; i < 2; i++) {
      const { status, body } = await chat('unattended-allow')
      expect(status, JSON.stringify(body)).toBe(200)
      expect(body.choices[0].message.content).toBe('echo tool ran')
    }
    for (const policy of [undefined, 'unattended-deny']) {
      const { status, body } = await chat(policy)
      expect(status, JSON.stringify(body)).toBe(501)
      expect(body.error).toMatchObject({ type: 'capability_denied', message: expect.stringMatching(/not authorized/) })
    }
    const unexpected = await chat('unattended-allow', 'always ask')
    expect(unexpected.status).toBe(501)
    expect(unexpected.body.error).toMatchObject({ type: 'capability_denied', message: expect.stringContaining('retained session') })
    const opened = (await calls(cwd)).filter(call => ['session/new', 'session/load'].includes(call.method))
    expect(opened.map(call => call.params?._meta?.yoloMode)).toEqual([true, true, false, false, true])

    // A retained session asks, and its policy answers: unattended-deny refuses the tool.
    const session = await retained('grok', 'grok-retained-tool', 'unattended-deny')
    try {
      const events = await runEvents(await session.turn('use a tool'))
      expect(textOf(events)).not.toContain('tool ran')
      const opened = (await calls(session.cwd)).find((call) => call.method === 'session/new')
      expect(opened?.params?._meta?.yoloMode).toBe(false)
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  it('runs a retained goose session in approve mode, so its policy answers each tool call, and claims no interaction it has not measured', async () => {
    const session = await retained('goose', 'goose-retained', 'unattended-deny')
    try {
      await runEvents(await session.turn('one'))
      const launch = (await calls(session.cwd)).find((call) => call.method === 'launch')!
      expect(launch.args).toEqual(['acp'])
      expect(launch.env).toMatchObject({ GOOSE_MODE: 'approve', GOOSE_PROVIDER: null, GOOSE_DISABLE_KEYRING: null, GROK_FOLDER_TRUST: null })
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
    const capabilities = await fetch(`${bridge.url}/v1/capabilities?model=goose`, { signal: AbortSignal.timeout(15_000) })
    const document = await capabilities.json() as Record<string, any>
    expect(capabilities.status, JSON.stringify(document)).toBe(200)
    // No interaction kind is claimed: the document omits interactions, which the contract reads as none.
    expect(document.interactions).toBeUndefined()
  }, 40_000)

  it('keeps the last content of a tool call whose agent resends all of it with every fragment', async () => {
    const session = await retained('goose', 'goose-long-write')
    try {
      const events = await runEvents(await session.turn('write a long file'))
      const states = events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'tool').map((event) => event.part.state)
      // 300 resends of up to 30,000 characters: the call starts, runs and settles once.
      expect(states.length).toBeLessThanOrEqual(4)
      expect(states.at(-1)).toMatchObject({ status: 'completed', output: 'wrote 300 lines' })
      expect(textOf(events)).toBe('echo write a long file')
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  it.each([['qwen-code', 'hold'], ['qwen-code', 'work and hold'], ['github-copilot', 'hold'], ['github-copilot', 'work and hold']])(
    'continues a one-shot %s conversation whose first turn was stopped (%s)', async (model, first) => {
      const cwd = await workspace('stopped-first'), session = `stopped-${randomBytes(3).toString('hex')}`, runId = `${session}-run`
      const chat = (content: string, extra: Record<string, unknown> = {}) =>
        post('/v1/chat/completions', { model, cwd, stream: false, session_id: session, messages: [{ role: 'user', content }], ...extra })
      const stopped = chat(first, { run_id: runId }).catch(() => undefined)
      await vi.waitFor(async () => { expect((await calls(cwd)).map((call) => call.method)).toContain('session/prompt') }, { timeout: 10_000 })
      if (first !== 'hold') await new Promise((resolve) => setTimeout(resolve, 300))
      expect((await post(`/v1/runs/${runId}/cancel?wait_ms=10000`, {})).status).toBeLessThan(300)
      await stopped
      for (const word of ['second', 'third']) {
        const next = await chat(word)
        expect(next.status, JSON.stringify(next.body)).toBe(200)
        expect(next.body.choices[0].message.content).toBe(`echo ${word}`)
      }
      const seen = await calls(cwd)
      // The third turn continues the session the second one was given.
      expect(seen.filter((call) => call.method === 'session/new')).toHaveLength(2)
      expect(seen.filter((call) => call.method === 'session/load')).toHaveLength(2)
    }, 60_000)

  it('still refuses a conversation with finished turns whose agent lost it, rather than dropping what was said', async () => {
    const cwd = await workspace('lost'), session = `lost-${randomBytes(3).toString('hex')}`
    const chat = (content: string) => post('/v1/chat/completions', { model: 'qwen-code', cwd, stream: false, session_id: session, messages: [{ role: 'user', content }] })
    expect((await chat('first')).status).toBe(200)
    const id = (await calls(cwd)).find((call) => call.method === 'session/prompt')!.params!.sessionId
    await rm(join(root, 'bin', 'state', `${id}.saved`))
    const next = await chat('second')
    expect(next.status).toBe(502)
    expect(next.body.error.message).toContain('Resource not found')
  }, 40_000)

  it('does not report an agent ready after a retained turn was refused as signed out, until a turn works', async () => {
    const health = async () => ((await (await fetch(`${bridge.url}/health`)).json()) as { backends: Event[] }).backends.find(({ name }) => name === 'qwen-code')
    const session = await retained('qwen-code', 'signed-out')
    try {
      expect(await health()).toMatchObject({ state: 'ready' })
      await runEvents(await session.turn('signed out'))
      expect(await health()).toMatchObject({ state: 'error', detail: expect.stringContaining('was refused because it is signed out') })
      const works = await post('/v1/chat/completions', { model: 'qwen-code', cwd: session.cwd, stream: false, messages: [{ role: 'user', content: 'hello' }] })
      expect(works.status).toBe(200)
      expect(await health()).toMatchObject({ state: 'ready' })
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  it('reports what each Copilot prompt added to the usage totals its process reports', async () => {
    const session = await retained('github-copilot', 'copilot-usage')
    try {
      const usage = async (message: string) => (await runEvents(await session.turn(message)))
        .filter((event) => event.type === 'usage').map((event) => [event.usage?.inputTokens, event.usage?.outputTokens])
      expect(await usage('one')).toEqual([[10, 2]])
      expect(await usage('two')).toEqual([[10, 2]])
      // A retained session runs without the unattended flag: the turn's interaction policy answers permissions.
      expect((await calls(session.cwd)).find((call) => call.method === 'launch')?.args).toEqual(['--acp'])
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  it('reports what each DeepSeek Harness prompt added to its session totals', async () => {
    const session = await retained('deepseek-harness', 'dsh-usage')
    try {
      const usage = async (message: string) => (await runEvents(await session.turn(message)))
        .filter((event) => event.type === 'usage').map((event) => [event.usage?.inputTokens, event.usage?.outputTokens])
      expect(await usage('one')).toEqual([[10, 2]])
      expect(await usage('two')).toEqual([[10, 2]])
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  // Grok queues a second prompt behind the running one; DeepSeek Harness refuses it. Each is cancelled first,
  // and the steer is sent once the agent has answered the cancelled prompt.
  it.each([['grok', 'grok', ['agent', 'stdio']], ['deepseek-harness', 'dsh', ['--profile', 'acp']]] as const)(
    'steers a running %s turn by cancelling the running prompt first', async (model, flavor, args) => {
      const session = await retained(model, `${flavor}-steer`)
      try {
        const running = await session.turn('hold')
        // The Bridge accepts a turn before it reaches the agent, and only a prompt the agent has can be steered.
        await vi.waitFor(async () => expect((await calls(session.cwd)).some((call) => call.method === 'session/prompt')).toBe(true),
          { timeout: 15_000, interval: 25 })
        const status = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(running)}`)
        const header = (name: string) => status.headers.get(`x-run-${name}`)
        const steered = await post(`/v1/sessions/${session.id}/steer`, { operationId: `steer-${randomBytes(3).toString('hex')}`, message: 'turn left',
          run: { runId: header('id'), requestDigest: header('request-digest'), provider: header('provider'), environmentId: header('environment-id'),
            sessionId: header('session-id'), executionId: header('execution-id') } })
        expect(steered.status, JSON.stringify(steered.body)).toBeLessThan(300)
        expect(textOf(await runEvents(running))).toBe('echo turn left')
        const mine = await calls(session.cwd)
        expect(mine.find((call) => call.method === 'launch')?.args).toEqual([...args])
        const order = mine.filter((call) => call.method === 'session/cancel' || (call.method === 'session/prompt' && call.params?.prompt?.[0]?.text === 'turn left'))
          .map((call) => call.method)
        expect(order).toEqual(['session/cancel', 'session/prompt'])
      } finally {
        await post(`/v1/sessions/${session.id}/close`, {})
      }
    }, 40_000)
})
