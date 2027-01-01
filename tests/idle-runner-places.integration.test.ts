/**
 * The places finished agents keep, through the real Bridge listener with its default bound of four runner processes. The
 * stand-ins are a `claude` and a `codex app-server` that keep each session's messages on disk, as the real ones do, and
 * note when each process starts and ends. An answer names the process, every message the session has heard, and whether it
 * has the tool its first turn gave it. No model is called.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ScopedSemaphore } from '../src/executors/scoped-host.js'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'idle-runner-places'

/** What both stand-ins share. `background` leaves a command running after the turn; `hold` keeps the turn running. */
const shared = String.raw`
const readline = require('node:readline')
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const flag = (name) => existsSync(join(__dirname, name))
const note = (what, session) => appendFileSync(join(__dirname, 'log'), what + ' ' + session + ' ' + process.pid + '\n')
const store = (session) => join(__dirname, 'heard-' + session + '.json')
const heard = (session) => existsSync(store(session)) ? JSON.parse(readFileSync(store(session), 'utf8')) : []
const hear = (session, text) => { const all = [...heard(session), text]; writeFileSync(store(session), JSON.stringify(all))
  return 'PID ' + process.pid + ' HEARD ' + all.join(',') + ' WITH ' + (given() ? 'notes' : 'no tools') }
// The tools the Bridge started this process with: named in its arguments, a file they name, or its own config file.
const given = () => [...process.argv, ...[...process.argv, join(process.env.CODEX_HOME || '', 'config.toml')].filter((path) => path.startsWith('/') && existsSync(path) && !path.endsWith('.cjs') && !path.endsWith('node'))
  .map((path) => { try { return readFileSync(path, 'utf8') } catch { return '' } })].some((text) => text.includes('play-notes'))
const when = (name, then) => { const timer = setInterval(() => { if (flag(name)) { clearInterval(timer); then() } }, 20) }
const leave = (session) => setTimeout(() => { note('end', session); process.exit(0) }, flag('slow-exit') ? 1500 : 0)
`

const claude = shared + String.raw`
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const resumed = process.argv.indexOf('--resume')
const session = process.argv[(resumed < 0 ? process.argv.indexOf('--session-id') : resumed) + 1]
note('start', session)
let line = 0
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-configured', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('close', () => leave(session)).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_request')
    return emit({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], pid: process.pid } } })
  if (message.type !== 'user') return
  const text = message.message.content[0].text, answer = hear(session, text), id = 'm-' + (++line)
  const said = () => {
    emit({ type: 'stream_event', session_id: session, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } } })
    emit({ type: 'assistant', uuid: 'a-' + process.pid + '-' + line, session_id: session, parent_tool_use_id: null, message: { id, role: 'assistant', model: 'model-a', content: [{ type: 'text', text: answer }], usage: { input_tokens: 2, output_tokens: 1 } } })
    emit({ type: 'result', subtype: 'success', session_id: session, result: answer, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
  }
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  if (text === 'background') {
    emit({ type: 'system', subtype: 'task_started', uuid: 't-1', session_id: session, task_id: 'shell-1', tool_use_id: 'toolu_shell', task_type: 'local_bash', description: 'a long build' })
    when('finish-' + session, () => emit({ type: 'system', subtype: 'task_notification', uuid: 't-2', session_id: session, task_id: 'shell-1', status: 'completed' }))
  }
  if (text === 'hold') when('finish-' + session, said)
  else said()
})
`

const codex = shared + String.raw`
if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(2)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
let threadId = '019f3889-c05e-70c3-ae9f-' + String(process.pid).padStart(12, '0'), turns = 0
readline.createInterface({ input: process.stdin }).on('close', () => leave(threadId)).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/resume') threadId = params.threadId
    note('start', threadId)
    return send({ id, result: { thread: { id: threadId }, model: 'codex-configured', reasoningEffort: null } })
  }
  if (method !== 'turn/start') return send({ id, result: {} })
  const turn = { id: 'turn-' + process.pid + '-' + (++turns) }, text = params.input[0].text, answer = hear(threadId, text)
  send({ id, result: { turn } })
  send({ method: 'turn/started', params: { threadId, turn: { ...turn, status: 'inProgress' } } })
  const item = { type: 'commandExecution', id: 'command-1', command: 'a long build', cwd: '/', status: 'inProgress', commandActions: [] }
  if (text === 'background') {
    send({ method: 'item/started', params: { threadId, turnId: turn.id, item } })
    when('finish-' + threadId, () => send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: '' } } }))
  }
  const said = () => {
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta: answer } })
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
  }
  if (text === 'hold') when('finish-' + threadId, said)
  else setTimeout(said, 20)
})
`

/** An ACP agent: the Bridge cannot continue its session in a new process. */
const qwen = shared + String.raw`
if (process.argv.includes('--version')) { console.log('0.9.0'); process.exit(0) }
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const session = 'qwen-' + process.pid
readline.createInterface({ input: process.stdin }).on('close', () => leave(session)).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (method === 'session/new') { note('start', session); return send({ id, result: { sessionId: session } }) }
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: hear(session, params.prompt[0].text) } } } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'method not found' } })
})
`

const CLAUDE = 'claude-code/anthropic/sonnet', CODEX = 'codex/codex-configured', QWEN = 'qwen-code'

let root: string, bridge: BridgeServer
let counter = 0
const opened: string[] = []
const flags: string[] = []

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'idle-runner-places-')))
  await mkdir(join(root, 'codex-home'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  // The host executor and its bound of four, also where systemd would give each runner a scope.
  vi.stubEnv('XDG_RUNTIME_DIR', '')
  for (const [name, text] of Object.entries({ claude, codex, qwen })) await writeFile(join(root, `${name}.cjs`), `#!${process.execPath}\n${text}`, { mode: 0o700 })
  await start()
}, 60_000)

const start = async (env: Record<string, string> = {}): Promise<void> => {
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude,codex,qwen', CLAUDE_BIN: join(root, 'claude.cjs'),
      CODEX_BIN: join(root, 'codex.cjs'), QWEN_BIN: join(root, 'qwen.cjs'), ...env }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}

afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

afterEach(async () => {
  for (const name of flags.splice(0)) rmSync(join(root, name), { force: true })
  for (const id of opened.splice(0)) await call(`/v1/sessions/${id}/close`, {})
})

const raise = (name: string): void => { writeFileSync(join(root, name), ''); flags.push(name) }

const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

const open = async (model: string): Promise<string> => {
  const id = `place-${++counter}`
  const created = await call('/v1/sessions', { id, model, cwd: await mkdtemp(join(root, 'work-')), interaction_policy: 'unattended-allow' })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
  opened.push(id)
  return id
}

/** Asks for one turn that waits at most `wait` ms for a place. */
const ask = async (id: string, message: string, wait = 8_000, more: Record<string, unknown> = {}) => {
  const runId = `${id}-run-${++counter}`
  const response = await call(`/v1/sessions/${id}/turns`, { message, run_id: runId, execution_id: runId,
    execution: { kind: 'host', acquireTimeoutMs: wait }, ...more })
  return { runId, status: response.status, body: await response.text() }
}

/** One turn to its end, and what the agent answered. */
const turn = async (id: string, message: string, more: Record<string, unknown> = {}): Promise<string> => {
  const { runId, status, body } = await ask(id, message, 8_000, more)
  expect(status, body).toBe(202)
  return await answer(runId)
}

const answer = async (runId: string): Promise<string> => {
  await vi.waitFor(async () => {
    expect(await (await call(`/v1/runs/${runId}`)).json()).toMatchObject({ terminal: true, status: 'done' })
  }, { timeout: 20_000, interval: 50 })
  const text = /PID \d+ HEARD [^"\\]*/u.exec(await (await call(`/v1/runs/${runId}/events`)).text())?.[0]
  return text ?? 'no answer'
}

/** Given with a session's first turn only. */
const TOOLS = { runtime_attachments: { mcp: { 'play-notes': { transport: 'stdio', command: '/bin/true' } } } }

type View = { status: string; turns: number; internal_session_id: string }
const view = async (id: string): Promise<View> => await (await call(`/v1/sessions/${id}`)).json() as View
const pidOf = (said: string): number => Number(/PID (\d+)/u.exec(said)?.[1])
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
/** The starts and ends of one session's processes, in order. */
const processes = async (id: string): Promise<string[]> => {
  const { internal_session_id: session } = await view(id)
  return readFileSync(join(root, 'log'), 'utf8').split('\n').filter((line) => line.split(' ')[1] === session).map((line) => line.split(' ')[0]!)
}

/** `count` agents that each finished one turn, in this order: their sessions and processes. */
const finished = async (model: string, messages = ['one', 'one', 'one', 'one']): Promise<Array<{ id: string; pid: number }>> => {
  const out = []
  for (const message of messages) {
    const id = await open(model)
    out.push({ id, pid: pidOf(await turn(id, message, TOOLS)) })
  }
  return out
}

describe.each([{ runner: 'Claude', model: CLAUDE }, { runner: 'Codex', model: CODEX }])('four finished $runner agents', ({ model }) => {
  it('let a fifth start, and the one that gave its place goes on in a new process with all it knew', async () => {
    const [first, ...others] = await finished(model)
    const fifth = await ask(await open(model), 'one')
    expect(fifth.status, fifth.body).toBe(202)
    await answer(fifth.runId)
    expect(alive(first!.pid)).toBe(false)
    expect(others.map(({ pid }) => alive(pid))).toEqual([true, true, true])
    expect(await view(first!.id)).toMatchObject({ status: 'idle', turns: 1 })

    const next = await turn(first!.id, 'two')
    expect(pidOf(next)).not.toBe(first!.pid)
    expect(next).toContain('HEARD one,two WITH notes')
    expect(await processes(first!.id)).toEqual(['start', 'end', 'start'])
  }, 60_000)

  it('keep a place whose command still runs, and give the next longest idle one', async () => {
    const [working, second] = await finished(model, ['background', 'one', 'one', 'one'])
    expect((await ask(await open(model), 'one')).status).toBe(202)
    expect([alive(working!.pid), alive(second!.pid)]).toEqual([true, false])
  }, 60_000)

  it('refuse a fifth only while each still has a command running', async () => {
    const all = await finished(model, ['background', 'background', 'background', 'background'])
    const refused = await ask(await open(model), 'one', 1_500)
    expect(refused.status, refused.body).toBe(429)
    expect(all.map(({ pid }) => alive(pid))).toEqual([true, true, true, true])
    const waiting = ask(await open(model), 'one')
    await sleep(300)
    raise(`finish-${(await view(all[2]!.id)).internal_session_id}`)
    const admitted = await waiting
    expect(admitted.status, admitted.body).toBe(202)
    expect(all.map(({ pid }) => alive(pid))).toEqual([true, true, false, true])
  }, 60_000)

  it('serve a turn that arrives while the process is being ended, never with two processes', async () => {
    const [first] = await finished(model)
    raise('slow-exit')
    const fifth = ask(await open(model), 'one')
    await sleep(300)
    expect(alive(first!.pid)).toBe(true)
    const [two, , other] = await Promise.all([ask(first!.id, 'two'), fifth, ask(first!.id, 'three', 8_000)])
    // A second caller of the same session is refused while the first one's turn is there, or runs after it.
    for (const { status, body } of [two, other]) expect([202, 409], body).toContain(status)
    for (const { runId } of [two, other].filter(({ status }) => status === 202)) await answer(runId)
    expect(two.status, two.body).toBe(202)
    expect(await processes(first!.id)).toEqual(['start', 'end', 'start'])
    expect(await turn(first!.id, 'four')).toMatch(/HEARD one,two(,three)?,four WITH notes/u)
  }, 60_000)
})

it('keeps an agent whose turn still runs', async () => {
  const held = await open(CLAUDE)
  const running = await ask(held, 'hold', 8_000, TOOLS)
  const [second] = await finished(CLAUDE, ['one', 'one', 'one'])
  expect((await ask(await open(CLAUDE), 'one')).status).toBe(202)
  expect(alive(second!.pid)).toBe(false)
  raise(`finish-${(await view(held)).internal_session_id}`)
  expect(await answer(running.runId)).toContain('HEARD hold')
}, 60_000)

it('closes a session while its process is being ended', async () => {
  const [first] = await finished(CLAUDE)
  raise('slow-exit')
  const fifth = ask(await open(CLAUDE), 'one')
  await sleep(300)
  const closed = await call(`/v1/sessions/${first!.id}/close`, {})
  expect(closed.status, await closed.clone().text()).toBe(200)
  expect(await closed.json()).toMatchObject({ session: { status: 'closed' } })
  expect((await fifth).status).toBe(202)
  expect((await ask(first!.id, 'two')).status).toBe(409)
}, 60_000)

it('never ends an agent whose session it cannot continue', async () => {
  const all = await finished(QWEN)
  const refused = await ask(await open(QWEN), 'one', 1_500)
  expect(refused.status, refused.body).toBe(429)
  expect(all.map(({ pid }) => alive(pid))).toEqual([true, true, true, true])
}, 60_000)

it('ends a place only for a waiter that can take it, where some places are kept for reserved callers', async () => {
  const places = new ScopedSemaphore({ maxConcurrency: 3, reservedConcurrency: 1, acquireDeadlineMs: 5_000, maxAcquireDeadlineMs: 5_000 })
  const ended: string[] = []
  const idle = async (name: string, lane: 'reserved' | 'bulk') => {
    await places.acquire(lane)
    const place = {}
    places.offer(place, lane, { canEnd: () => true, end: async () => { ended.push(name); places.idle.gone(place); places.release(lane); return true } })
  }
  await idle('reserved one', 'reserved')
  await idle('bulk one', 'bulk')
  await idle('bulk two', 'bulk')
  // Bulk work fills its two places, so ending the reserved one, idle longest, would not let a bulk caller in.
  await places.acquire('bulk')
  expect(ended).toEqual(['bulk one'])
  await places.acquire('reserved')
  expect(ended).toEqual(['bulk one', 'reserved one'])
}, 10_000)

it('ends no finished agent while nobody waits', async () => {
  const all = await finished(CODEX, ['one', 'one', 'one'])
  await sleep(1_200)
  expect(all.map(({ pid }) => alive(pid))).toEqual([true, true, true])
  expect(existsSync(join(root, 'log'))).toBe(true)
}, 60_000)
