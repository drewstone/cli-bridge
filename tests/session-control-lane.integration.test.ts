/**
 * Session controls (`/fork`, `/compact`, `/controls`) through a real Bridge listener and the host spawner.
 *
 * A control holds the session's lane as a turn does: a turn posted while the runner is still changing its mode waits
 * for the change, and its prompt reaches the agent only after the agent has answered it. The synthetic ACP agent,
 * served as Qwen Code from its registry row, takes 1.5 s to answer `session/set_mode` to `default`.
 *
 * A fork is refused for a backend that keys its native state by the Bridge session (Codex isolated), since the forked
 * thread is written into the parent's state directory and the fork's first turn would look in its own. The Codex binary
 * only answers `--version`: the refusal comes before any runner. No model is called.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const agent = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('0.0.0-fixture'); process.exit(0) }
const state = path.join(__dirname, 'state')
fs.mkdirSync(state, { recursive: true })
const log = (entry) => fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify({ pid: process.pid, cwd: process.cwd(), at: Date.now(), ...entry }) + '\n')
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line), params = message.params || {}
  log({ method: message.method, params })
  if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (message.method === 'session/new') return send({ id: message.id, result: { sessionId: 'qwen-' + Date.now() + '-' + Math.random().toString(16).slice(2), modes } })
  if (message.method === 'session/load') return send({ id: message.id, result: { modes } })
  if (message.method === 'session/set_mode') {
    const delay = params.modeId === 'default' ? 1500 : 0
    return setTimeout(() => { log({ method: 'session/set_mode:answered', params }); send({ id: message.id, result: {} }) }, delay)
  }
  if (message.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'echo ' + params.prompt[0].text }, messageId: 'm-' + Math.random().toString(16).slice(2) } } })
    return send({ id: message.id, result: { stopReason: 'end_turn' } })
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'method not found' } })
})
`

const codex = String.raw`
if (process.argv.includes('--version')) { console.log('codex-cli 0.0.0-fixture'); process.exit(0) }
process.stderr.write('this fixture only answers --version\n')
process.exit(2)
`

type Call = { pid: number; cwd: string; at: number; method: string; params: Record<string, any> }

describe('session controls hold the session lane', () => {
  let root: string, bridge: BridgeServer
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'session-control-lane-')))
    await mkdir(join(root, 'bin'))
    await writeFile(join(root, 'bin', 'qwen.cjs'), `#!${process.execPath}\n${agent}`, { mode: 0o700 })
    await writeFile(join(root, 'bin', 'codex.cjs'), `#!${process.execPath}\n${codex}`, { mode: 0o700 })
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'qwen-code,codex',
      QWEN_BIN: join(root, 'bin', 'qwen.cjs'), CODEX_BIN: join(root, 'bin', 'codex.cjs'), BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }, 30_000)

  const calls = async (cwd: string) => (await readFile(join(root, 'bin', 'state', 'calls.jsonl'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Call).filter((call) => call.cwd === cwd)
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${bridge.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  const settle = async (runId: string) => {
    await (await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { signal: AbortSignal.timeout(20_000) })).text()
  }
  const created = async (name: string, model: string) => {
    const cwd = join(root, `${name}-${randomBytes(3).toString('hex')}`), id = `${name}-${randomBytes(3).toString('hex')}`
    await mkdir(cwd)
    const made = await post('/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-deny' })
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300)
    return { id, cwd }
  }
  const turn = async (id: string, n: number) => {
    const begun = await post(`/v1/sessions/${id}/turns`, { message: `turn ${n}`, turn_id: `${id}-${n}`, run_id: `${id}-${n}-run`, execution_id: `${id}-${n}-execution` })
    expect(begun.status, JSON.stringify(begun.body)).toBeLessThan(300)
    await settle(String(begun.body.run.id))
    return begun
  }

  it("does not send a turn's prompt while the runner is still changing its mode", async () => {
    const s = await created('lane', 'qwen-code')
    await turn(s.id, 1)
    const changing = post(`/v1/sessions/${s.id}/controls`, { mode: 'default' })
    // The turn is posted once the agent has the mode change and before it answers it.
    for (let tries = 0; !(await calls(s.cwd)).some((call) => call.method === 'session/set_mode'); tries += 1) {
      expect(tries).toBeLessThan(200)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const [changed] = await Promise.all([changing, turn(s.id, 2)])
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    const order = (await calls(s.cwd)).map((call) => call.method)
      .filter((method) => method.startsWith('session/set_mode') || method === 'session/prompt')
    expect(order).toEqual(['session/prompt', 'session/set_mode', 'session/set_mode:answered', 'session/prompt'])
    await post(`/v1/sessions/${s.id}/close`, {})
  }, 60_000)

  it('refuses to fork an isolated Codex session, whose thread store is keyed by the Bridge session', async () => {
    const s = await created('codex-fork', 'codex')
    const forked = await post(`/v1/sessions/${s.id}/fork`, { id: `${s.id}-child` })
    expect(forked.status, JSON.stringify(forked.body)).toBe(501)
    expect(JSON.stringify(forked.body)).toContain('keyed by the Bridge session')
    const child = await fetch(`${bridge.url}/v1/sessions/${s.id}-child`)
    expect(child.status).toBe(404)
  }, 30_000)
})
