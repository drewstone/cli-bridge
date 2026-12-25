/**
 * A retained Claude Code session whose turn starts a background task that ends after the turn's answer, or never,
 * through the real Bridge listener, the host executor and the shared driver, with a stream-json stand-in for Claude.
 * The stand-in writes what Claude Code 2.1.358 was recorded to write, in its order: `task_started` with
 * `is_backgrounded`, the `result`, and on the task's end `task_updated`, `task_notification`,
 * `background_tasks_changed` and a turn Claude starts on its own (`system` `init`), whose `result` names the task's
 * run. The task that never ends is a real process, as a dev server is. No model is called.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-background-task'
const HOLD_MS = 2_000
/** A caller calls a stream silent after 45 s without an event, so a held turn must speak well within that. */
const SILENT_AFTER_MS = 45_000

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
const { spawn } = require('node:child_process')
if (process.argv.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0) }
const log = (file, text) => fs.appendFileSync(path.join(process.cwd(), file), text + '\n')
log('starts.log', process.pid)
const flag = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null
const session = flag('--resume') ?? flag('--session-id')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
let line = 0, ask = null
const id = (prefix) => prefix + '-' + process.pid + '-' + (++line)
const system = (subtype, fields) => emit({ type: 'system', subtype, session_id: session, uuid: id('s'), ...fields })
const init = () => system('init', { model: 'claude-sonnet', permissionMode: 'default' })
const say = (content) => emit({ type: 'assistant', uuid: id('a'), parent_tool_use_id: null, message: { id: id('m'), model: 'claude-sonnet', content } })
const hear = (content) => emit({ type: 'user', uuid: id('u'), parent_tool_use_id: null, message: { role: 'user', content } })
const finish = (text, origin) => {
  say([{ type: 'text', text }])
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0, ...(origin ? { origin } : {}) })
}
const start = () => {
  const task = { task_id: id('task'), run_id: id('run'), tool_use_id: id('toolu') }
  say([{ type: 'tool_use', id: task.tool_use_id, name: 'Bash', input: { command: 'work', run_in_background: true } }])
  system('background_tasks_changed', { tasks: [{ task_id: task.task_id, run_id: task.run_id, task_type: 'local_bash' }] })
  system('task_started', { ...task, description: 'work', is_backgrounded: true, task_type: 'local_bash' })
  hear([{ type: 'tool_result', tool_use_id: task.tool_use_id, content: 'Command running in background with ID: ' + task.task_id }])
  return task
}
/** The task ends, and Claude starts a turn of its own in which it asks to run a command. */
const wake = (task) => {
  system('task_updated', { task_id: task.task_id, run_id: task.run_id, patch: { status: 'completed' } })
  system('task_notification', { ...task, status: 'completed', summary: 'done' })
  system('background_tasks_changed', { tasks: [] })
  init()
  const call = id('toolu')
  say([{ type: 'tool_use', id: call, name: 'Bash', input: { command: 'echo after' } }])
  ask = { id: 'woken', then: (behavior) => {
    hear([{ type: 'tool_result', tool_use_id: call, content: behavior, is_error: behavior !== 'allow' }])
    finish('WOKE ' + behavior, { kind: 'task-notification', producer: 'session-task', runId: task.run_id })
  } }
  emit({ type: 'control_request', request_id: ask.id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo after' } } })
}
init()
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_response' && ask && message.response.request_id === ask.id) {
    const { then } = ask
    ask = null
    log('answers.log', message.response.response.behavior)
    return then(message.response.response.behavior)
  }
  if (message.type !== 'user') return
  const text = String(message.message.content[0].text)
  for (const state of ['queued', 'started']) emit({ type: 'command_lifecycle', command_uuid: message.uuid, state })
  init()
  hear([{ type: 'text', text }])
  const task = text === 'job' || text === 'server' ? start() : null
  if (text === 'server') {
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    log('server.log', server.pid)
  }
  finish('HEARD ' + text)
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
  if (text === 'job') setTimeout(() => wake(task), 400)
})
`

describe('retained Claude session: a background task that outlives the answer', () => {
  let root: string, bridge: BridgeServer, limited: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-background-task-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    const start = async (name: string, env: Record<string, string>) => await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, name), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin, ...env }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
    // The operator of a Bridge nobody watches answers every ask there; its callers create ordinary sessions.
    bridge = await start('state', { BRIDGE_INTERACTION_POLICY: 'unattended-allow' })
    limited = await start('limited', { CLAUDE_BACKGROUND_HOLD_MS: String(HOLD_MS) })
  }, 60_000)
  afterAll(async () => {
    await Promise.all([bridge?.close(), limited?.close()])
    await rm(root, { recursive: true, force: true })
  })

  const call = async (on: BridgeServer, path: string, body?: unknown) => await fetch(`${on.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const open: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    for (const close of open.splice(0)) await close()
  })

  const session = async (on = bridge) => {
    const id = `background-${++counter}`
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call(on, '/v1/sessions', { id, model: 'claude-code/anthropic/sonnet', cwd })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    open.push(async () => await call(on, `/v1/sessions/${id}/close`, {}))
    return { id, cwd, on }
  }
  type Session = Awaited<ReturnType<typeof session>>
  const log = ({ cwd }: Session, name: string) => existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8').trim().split('\n') : []

  /** Admits one turn and reads its events until it ends. */
  const begin = async ({ id, on }: Session, message: string) => {
    const runId = `${id}-run-${++counter}`
    const started = await call(on, `/v1/sessions/${id}/turns`, { message, run_id: runId, execution_id: runId })
    expect(started.status, `turn ${message}: ${await started.clone().text()}`).toBe(202)
    const run = (await started.json() as Record<string, any>).run
    const ref = { runId, provider: run.provider, environmentId: run.environmentId, sessionId: id, executionId: run.executionId, requestDigest: run.requestDigest }
    const events: Array<Record<string, any>> = []
    const reading = new AbortController()
    open.unshift(async () => { reading.abort(); await call(on, `/v1/runs/${runId}/cancel?wait_ms=5000`, {}) })
    void (async () => {
      const response = await fetch(`${on.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: reading.signal })
      let rest = ''
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()!
        for (const line of lines) if (line.startsWith('data: {')) {
          const event = JSON.parse(line.slice(6)) as Record<string, any>
          events.push({ ...(event.event ?? event), at: Date.now() })
        }
      }
    })().catch(() => {})
    const texts = () => [...new Map(events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text')
      .map((event) => [event.part.id, String(event.part.text)])).values()]
    const status = async () => await (await call(on, `/v1/runs/${runId}`)).json() as { status: string; terminal: boolean }
    return {
      runId, ref, events, texts, status,
      waits: () => events.filter((event) => event.type === 'tool-heartbeat'),
      ended: async () => {
        await vi.waitFor(async () => expect((await status()).terminal).toBe(true), { timeout: 20_000, interval: 50 })
        return (await status()).status
      },
    }
  }
  const steer = async ({ id, on }: Session, run: Awaited<ReturnType<typeof begin>>, message: string) =>
    (await call(on, `/v1/sessions/${id}/steer`, { operationId: `${id}-steer-${++counter}`, run: run.ref, message })).status

  it('keeps the run open for the turn Claude starts when the task ends, and answers what that turn asks as the operator said', async () => {
    const on = await session()
    const run = await begin(on, 'job')
    expect(await run.ended()).toBe('done')
    await vi.waitFor(() => expect(run.texts()).toEqual(['HEARD job', 'WOKE allow']), { timeout: 5_000 })
    expect(log(on, 'answers.log')).toEqual(['allow'])
    // The session stands where the caller last read it, so the next message is a turn of the same process.
    const next = await begin(on, 'next')
    expect(await next.ended()).toBe('done')
    expect(log(on, 'starts.log')).toHaveLength(1)
  }, 60_000)

  it('says at once and every 15 s that only a background task holds the run, by the call that started it', async () => {
    const run = await begin(await session(), 'server')
    await vi.waitFor(() => expect(run.waits()).toHaveLength(2), { timeout: SILENT_AFTER_MS / 2, interval: 50 })
    const [first, second] = run.waits()
    const command = run.events.findLast((event) => event.type === 'message.part.updated' && event.part?.tool === 'Bash')!
    expect(first).toMatchObject({ toolName: 'Bash', partId: command.part.id })
    expect(command.part.state.status).toBe('completed')
    expect(second!.elapsedMs - first!.elapsedMs).toBeGreaterThanOrEqual(14_000)
    expect(second!.at - first!.at).toBeLessThan(SILENT_AFTER_MS / 2)
    expect(await run.status()).toMatchObject({ status: 'running', terminal: false })
  }, 60_000)

  it('hands messages to the same process while a server runs on, and a cancel then ends the run', async () => {
    const on = await session()
    const run = await begin(on, 'server')
    await vi.waitFor(() => expect(run.waits()).toHaveLength(1), { timeout: 10_000 })
    for (const [index, message] of ['first', 'second'].entries()) {
      const sentAt = Date.now()
      expect(await steer(on, run, message)).toBe(200)
      // Claude reads it now, not when the server ends, and then says again that the server holds the run.
      await vi.waitFor(() => expect(run.waits()).toHaveLength(index + 2), { timeout: 5_000 })
      expect(Date.now() - sentAt).toBeLessThan(5_000)
    }
    expect(run.texts()).toEqual(['HEARD server', 'HEARD first', 'HEARD second'])
    expect(log(on, 'starts.log')).toHaveLength(1)
    const [server] = log(on, 'server.log').map(Number)
    expect(() => process.kill(server!, 0)).not.toThrow()

    const cancelled = await call(on.on, `/v1/runs/${run.runId}/cancel`, {})
    expect(cancelled.status, await cancelled.clone().text()).toBeLessThan(300)
    expect(await run.ended()).toBe('cancelled')
  }, 60_000)

  it('ends the run at the operator\'s limit when the task outlives it', async () => {
    const on = await session(limited)
    const startedAt = Date.now()
    const run = await begin(on, 'server')
    expect(await run.ended()).toBe('done')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(HOLD_MS - 100)
    expect(run.texts()).toEqual(['HEARD server'])
    const next = await begin(on, 'next')
    expect(await next.ended()).toBe('done')
    expect(log(on, 'starts.log')).toHaveLength(1)
  }, 60_000)
})
