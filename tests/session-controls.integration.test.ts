/**
 * `POST /v1/sessions/:id/controls` through a real Bridge listener and the host spawner, against a synthetic ACP
 * agent served as Qwen Code from its registry row. The agent lists session modes (default, plan, and one that skips
 * every ask), can fork a session, and records each call. A mode that would skip the runner's asks is refused before it
 * reaches the agent; an allowed change is recorded on the session, kept across a Bridge restart, and applied again by
 * the next runner that opens the session's history (a fork's). Under subscriptions only, a model change is refused.
 * No model is called.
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
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }, { id: 'yolo', name: 'YOLO' }] }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line), params = message.params || {}
  fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify({ pid: process.pid, cwd: process.cwd(), method: message.method, params }) + '\n')
  if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } } } })
  if (message.method === 'session/new') return send({ id: message.id, result: { sessionId: 'qwen-' + Date.now() + '-' + Math.random().toString(16).slice(2), modes } })
  if (message.method === 'session/load') return send({ id: message.id, result: { modes } })
  if (message.method === 'session/fork') return send({ id: message.id, result: { sessionId: 'fork-' + Date.now() + '-' + Math.random().toString(16).slice(2), modes } })
  if (message.method === 'session/set_mode') return send({ id: message.id, result: {} })
  if (message.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'echo ' + params.prompt[0].text }, messageId: 'm-' + Math.random().toString(16).slice(2) } } })
    return send({ id: message.id, result: { stopReason: 'end_turn' } })
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'method not found' } })
})
`

type Call = { pid: number; cwd: string; method: string; params: Record<string, any> }

describe('session controls on a retained runner', () => {
  let root: string, bin: string, bridge: BridgeServer
  const start = async (extra: Record<string, string> = {}) => {
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'qwen-code',
      QWEN_BIN: bin, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off', ...extra })
    return await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  }
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'session-controls-')))
    await mkdir(join(root, 'bin'))
    bin = join(root, 'bin', 'qwen.cjs')
    await writeFile(bin, `#!${process.execPath}\n${agent}`, { mode: 0o700 })
    bridge = await start()
  })
  afterAll(async () => {
    await bridge?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }, 30_000)

  const calls = async (cwd: string) => (await readFile(join(root, 'bin', 'state', 'calls.jsonl'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Call).filter((call) => call.cwd === cwd)
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${bridge.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  const settle = async (runId: string) => {
    const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { signal: AbortSignal.timeout(15_000) })
    await response.text()
  }
  const session = async (name: string) => {
    const cwd = join(root, `${name}-${randomBytes(3).toString('hex')}`), id = `${name}-${randomBytes(3).toString('hex')}`
    await mkdir(cwd)
    const created = await post('/v1/sessions', { id, model: 'qwen-code', cwd, interaction_policy: 'unattended-deny' })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    let n = 0
    const turn = async (message: string) => {
      n += 1
      const begun = await post(`/v1/sessions/${id}/turns`, { message, turn_id: `${id}-${n}`, run_id: `${id}-${n}-run`, execution_id: `${id}-${n}-execution` })
      expect(begun.status, JSON.stringify(begun.body)).toBeLessThan(300)
      await settle(String(begun.body.run.id))
    }
    return { id, cwd, turn }
  }

  it('refuses a mode that skips the asks, and records an allowed one that the next runner applies again', async () => {
    const s = await session('controls')
    await s.turn('one')
    for (const mode of ['yolo', 'bypassPermissions', 'acceptEdits']) {
      const refused = await post(`/v1/sessions/${s.id}/controls`, { mode })
      expect(refused.status, JSON.stringify(refused.body)).toBe(400)
    }
    expect((await calls(s.cwd)).filter((call) => call.method === 'session/set_mode')).toEqual([])

    const changed = await post(`/v1/sessions/${s.id}/controls`, { mode: 'plan' })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect(changed.body.session.controls).toEqual({ mode: 'plan' })
    const first = (await calls(s.cwd)).filter((call) => call.method === 'session/set_mode')
    expect(first.map((call) => call.params.modeId)).toEqual(['plan'])

    // A fork carries the session's record; its first turn starts a new runner, which applies the mode before the prompt.
    const forkId = `${s.id}-fork`
    const forked = await post(`/v1/sessions/${s.id}/fork`, { id: forkId })
    expect(forked.status, JSON.stringify(forked.body)).toBe(201)
    expect(forked.body.controls).toEqual({ mode: 'plan' })
    const begun = await post(`/v1/sessions/${forkId}/turns`, { message: 'on the fork', turn_id: `${forkId}-1`, run_id: `${forkId}-1-run`, execution_id: `${forkId}-1-execution` })
    expect(begun.status, JSON.stringify(begun.body)).toBeLessThan(300)
    await settle(String(begun.body.run.id))
    const mine = await calls(s.cwd)
    const runners = [...new Set(mine.map((call) => call.pid))]
    expect(runners).toHaveLength(2)
    const second = mine.filter((call) => call.pid === runners[1])
    const order = second.map((call) => call.method).filter((method) => method === 'session/set_mode' || method === 'session/prompt')
    expect(order).toEqual(['session/set_mode', 'session/prompt'])
    expect(second.find((call) => call.method === 'session/set_mode')?.params.modeId).toBe('plan')
    await post(`/v1/sessions/${forkId}/close`, {})

    // The record outlives the Bridge.
    await bridge.close()
    bridge = await start()
    const after = await fetch(`${bridge.url}/v1/sessions/${s.id}`, { signal: AbortSignal.timeout(15_000) })
    expect(((await after.json()) as Record<string, any>).controls ?? null).toEqual({ mode: 'plan' })
    await post(`/v1/sessions/${s.id}/close`, {})
  }, 60_000)

  it("refuses a caller's own record of a session's controls at create", async () => {
    const cwd = join(root, `planted-${randomBytes(3).toString('hex')}`)
    await mkdir(cwd)
    const created = await post('/v1/sessions', { id: `planted-${randomBytes(3).toString('hex')}`, model: 'qwen-code', cwd,
      metadata: { runner_controls: { mode: 'yolo' } } })
    expect(created.status, JSON.stringify(created.body)).toBe(400)
  })

  it('refuses a model change under subscriptions only, since the runner was admitted for its launch model', async () => {
    await bridge.close()
    bridge = await start({ BRIDGE_SUBSCRIPTIONS_ONLY: 'on' })
    try {
      const cwd = join(root, `subscription-${randomBytes(3).toString('hex')}`), id = `subscription-${randomBytes(3).toString('hex')}`
      await mkdir(cwd)
      const created = await post('/v1/sessions', { id, model: 'qwen-code', cwd })
      expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
      const refused = await post(`/v1/sessions/${id}/controls`, { model: 'another-model' })
      expect(refused.status, JSON.stringify(refused.body)).toBe(409)
      expect(JSON.stringify(refused.body)).toContain('subscription')
    } finally {
      await bridge.close()
      bridge = await start()
    }
  }, 60_000)
})
