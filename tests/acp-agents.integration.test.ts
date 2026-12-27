/**
 * Copilot CLI, Qwen Code, Grok CLI and DeepSeek Harness through a real Bridge listener and the host
 * spawner, against a synthetic agent per CLI that keeps each one's measured rules (acp-agents.ts):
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
  mcpConfig: mcpFile ? JSON.parse(fs.readFileSync(mcpFile, 'utf8')) : null })
const say = (sessionId, text, extra = {}) => send({ method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId: 'm-' + Math.random().toString(16).slice(2), ...extra } } })
let unattended = false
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
const queued = []
const answer = (id, sessionId, text) => {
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
  return send({ id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 5, outputTokens: 1 } } } })
}
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line), params = message.params || {}
  log({ method: message.method, params })
  if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (message.method === 'session/new' || message.method === 'session/load') {
    unattended = params._meta?.yoloMode === true
    const sessionId = params.sessionId || flavor + '-' + Date.now() + '-' + Math.random().toString(16).slice(2)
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
    if (flavor === 'grok' && (text === 'needs permission' && !unattended || text === 'always ask'))
      return send({ id: 499, method: 'session/request_permission', params: { sessionId: params.sessionId,
        toolCall: { kind: 'other', title: 'fixture' }, options: [{ kind: 'allow_once', optionId: 'once' }] } })
    if (held !== null) {
      // Grok queues a second prompt behind the running one; Copilot and Qwen end the running one and answer it.
      if (flavor === 'grok') return void queued.push({ id: message.id, sessionId: params.sessionId, text })
      if (flavor === 'dsh') return send({ id: message.id, error: { code: -32602, message: 'Invalid params: a prompt is already in flight for this session' } })
      send({ id: held, result: { stopReason: 'cancelled' } })
      held = null
      return answer(message.id, params.sessionId, text)
    }
    if (text === 'hold') { held = message.id; return }
    return answer(message.id, params.sessionId, text)
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'method not found' } })
})
`

type Call = { flavor: string; cwd: string; method: string; params?: Record<string, any>; args?: string[]; blocking?: string | null
  route?: string | null; mcpFile?: string | null; mcpConfig?: Record<string, any> | null; telemetry?: string | null }
type Event = Record<string, any>

const COPILOT_ROUTE = 'http://127.0.0.1:9/copilot/v1'
const GROK_ROUTE = 'http://127.0.0.1:9/grok/v1'

describe('Copilot CLI, Qwen Code, Grok CLI and DeepSeek Harness over ACP through the Bridge', () => {
  let root: string, bridge: BridgeServer
  const saved = { copilot: process.env.COPILOT_PROVIDER_BASE_URL, grok: process.env.GROK_MODELS_BASE_URL, dsh: process.env.DSH_HOME }
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'acp-agents-')))
    await mkdir(join(root, 'bin', 'state'), { recursive: true })
    await writeFile(join(root, 'bin', 'state', 'calls.jsonl'), '')
    const bins: Record<string, string> = {}
    for (const flavor of ['copilot', 'qwen', 'grok', 'hermes', 'dsh']) {
      bins[flavor] = join(root, 'bin', `${flavor}.cjs`)
      await writeFile(bins[flavor]!, `#!${process.execPath}\n${agent(flavor)}`, { mode: 0o700 })
    }
    // The route variables the host allowlist drops unless the agent's launch names them.
    process.env.COPILOT_PROVIDER_BASE_URL = COPILOT_ROUTE
    process.env.GROK_MODELS_BASE_URL = GROK_ROUTE
    process.env.DSH_HOME = join(root, 'dsh-home')
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'github-copilot,qwen-code,grok,hermes,deepseek-harness',
      COPILOT_BIN: bins.copilot, QWEN_BIN: bins.qwen, GROK_BIN: bins.grok, HERMES_BIN: bins.hermes, DSH_BIN: bins.dsh, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    for (const [name, value] of [['COPILOT_PROVIDER_BASE_URL', saved.copilot], ['GROK_MODELS_BASE_URL', saved.grok], ['DSH_HOME', saved.dsh]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }, 30_000)

  const workspace = async (name: string) => {
    const cwd = join(root, `${name}-${randomBytes(3).toString('hex')}`)
    await mkdir(cwd)
    return cwd
  }
  const calls = async (cwd: string) => (await readFile(join(root, 'bin', 'state', 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean)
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
  const retained = async (model: string, name: string, agent_profile?: unknown) => {
    const cwd = await workspace(name), id = `${name}-${randomBytes(3).toString('hex')}`
    const created = await post('/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-allow', agent_profile })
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
      { model: 'qwen-code', flavor: 'qwen', args: ['--acp', '--safe-mode', '--approval-mode', 'yolo'], usage: { prompt_tokens: 7, completion_tokens: 3 } },
      { model: 'grok', flavor: 'grok', args: ['agent', 'stdio'], usage: { prompt_tokens: 5, completion_tokens: 1 } },
      // DeepSeek Harness's ACP answers carry no token counts; its projection cache does.
      { model: 'deepseek-harness', flavor: 'dsh', args: ['--profile', 'acp'], usage: { prompt_tokens: 10, completion_tokens: 2 } },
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
    }
  }, 60_000)

  it('applies Grok unattended permission to the requested one-shot turn, including continuation', async () => {
    const cwd = await workspace('grok-one-shot'), session_id = `grok-${randomBytes(3).toString('hex')}`
    const chat = (interaction_policy?: string, content = 'needs permission') => post('/v1/chat/completions', { model: 'grok', session_id, cwd,
      stream: false, messages: [{ role: 'user', content }], interaction_policy })
    for (let turn = 0; turn < 2; turn++) {
      const result = await chat('unattended-allow')
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect(result.body.choices[0].message.content).toBe('echo needs permission')
    }
    for (const policy of [undefined, 'unattended-deny']) {
      const result = await chat(policy)
      expect(result.status).toBe(501)
      expect(result.body.error).toMatchObject({ type: 'capability_denied', message: expect.stringMatching(/unattended.*(denied|not authorized|not allowed)/i) })
    }
    const unexpected = await chat('unattended-allow', 'always ask')
    expect(unexpected.status).toBe(501)
    expect(unexpected.body.error).toMatchObject({ type: 'capability_denied', message: expect.stringContaining('retained session') })
    const log = await calls(cwd)
    expect(log.filter((call) => call.method === 'launch').map((call) => call.args?.includes('--always-approve')))
      .toEqual([true, true, false, false, true])
    expect(log.filter((call) => ['session/new', 'session/load'].includes(call.method)).map((call) => call.params?._meta?.yoloMode))
      .toEqual([true, true, false, false, true])
  }, 40_000)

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
    const session = await retained('grok', 'grok-retained-mcp', agent_profile)
    try {
      const nonce = randomBytes(4).toString('hex')
      expect(textOf(await runEvents(await session.turn('call echo ' + nonce)))).toBe('echo from MCP ' + nonce)
    } finally {
      await post(`/v1/sessions/${session.id}/close`, {})
    }
  }, 40_000)

  it.each(['grok', 'hermes'])('refuses restricted %s profiles before chat or retained launch', async (model) => {
    const rules = { edit: 'deny', write: 'deny', bash: 'deny' }
    const profiles = [{ name: 'reader', permissions: rules }, { name: 'delegated',
      subagents: { worker: { description: 'Checks the result', prompt: 'Check the result.', permissions: rules } } }]
    for (const agent_profile of profiles) {
      const cwd = await workspace(model)
      const chat = await post('/v1/chat/completions', { model, cwd, stream: false, messages: [{ role: 'user', content: 'hi' }],
        ...(model === 'grok' ? { interaction_policy: 'unattended-allow' } : {}), agent_profile })
      expect(chat.status, JSON.stringify(chat.body)).toBe(501)
      expect(chat.body.error).toMatchObject({ type: 'capability_denied', provider_dispatch: 'not_started' })
      const native = await post('/v1/sessions', { id: `reader-${randomBytes(3).toString('hex')}`, model, cwd, agent_profile })
      expect(native.status, JSON.stringify(native.body)).toBe(501)
      expect(await calls(cwd)).toEqual([])
    }
  })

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

  it('starts retained Qwen sessions with caller-supplied configuration', async () => {
    const session = await retained('qwen-code', 'qwen-settings')
    try {
      expect(textOf(await runEvents(await session.turn('one')))).toBe('echo one')
      expect((await calls(session.cwd)).find((call) => call.method === 'launch')?.args).toEqual(['--acp', '--safe-mode'])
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
