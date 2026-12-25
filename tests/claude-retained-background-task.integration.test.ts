/**
 * A retained Claude Code session whose turn starts a background task (`run_in_background`) that ends after the
 * turn's `result`, or never, through the real Bridge listener and a stream-json stand-in. The stand-in writes what
 * Claude Code 2.1.347 and 2.1.358 were measured to write: `task_started` with `is_backgrounded`, the `result`, then on
 * the task's end `task_updated`, `task_notification`, `background_tasks_changed` and a turn Claude starts on its own
 * (`system` `init`) that asks a permission. 2.1.358 also names each task's `run_id`, opens one such turn per ended task
 * and names that `run_id` in the turn's `result` as `origin.runId`; a task that ends while Claude still answers a
 * message is reported before that message's `result`, and Claude's own turn follows it. No model is called.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-background-task'
const MODEL = 'claude-code/anthropic/sonnet'
const HOLD_MS = 2_000
/** Braid calls a stream silent after 45 s without an event, so a held turn must speak well within that. */
const SILENT_AFTER_MS = 45_000

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0) }
const log = (file, text) => fs.appendFileSync(path.join(process.cwd(), file), text + '\n')
log('starts.log', 'start')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = '00000000-0000-4000-8000-000000000348'
let n = 0, line = 0, waiting = null, pendingJob = null
const id = (prefix) => prefix + '-' + (++line)
const system = (subtype, fields) => emit({ type: 'system', subtype, session_id: session, uuid: id('s'), ...fields })
const say = (content, parent) => emit({ type: 'assistant', uuid: id('a'), parent_tool_use_id: parent ?? null, message: { id: id('m'), model: 'claude-sonnet', content } })
const hear = (content) => emit({ type: 'user', uuid: id('u'), parent_tool_use_id: null, message: { role: 'user', content } })
const finish = (text, origin) => {
  say([{ type: 'text', text }])
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0, ...(origin ? { origin } : {}) })
}
const noticeOf = (job) => job.run_id ? { kind: 'task-notification', producer: 'session-task', runId: job.run_id } : undefined
/** The turn Claude starts by itself: one tool call that waits on a permission answer. */
const selfTurn = (word, { origin, tool = 'Bash', input = { command: 'echo after' }, then } = {}) => {
  system('init', { model: 'claude-sonnet', permissionMode: 'default' })
  const call = 'toolu_self_' + word
  say([{ type: 'tool_use', id: call, name: tool, input }])
  waiting = { id: 'perm-' + word, then: (behavior) => {
    hear([{ type: 'tool_result', tool_use_id: call, content: behavior === 'allow' ? 'after' : 'denied', is_error: behavior !== 'allow' }])
    finish(word + ':' + behavior, origin)
    if (then) then()
  } }
  emit({ type: 'control_request', request_id: waiting.id, request: { subtype: 'can_use_tool', tool_name: tool, input } })
}
/** Starts background shells and ends the message's turn; the shells' ids. */
const background = (names, runIds) => {
  const jobs = names.map((name) => ({ task_id: name + '-' + n, tool_use_id: 'toolu_' + name + '_' + n, ...(runIds ? { run_id: 'run-' + name + '-' + n } : {}) }))
  say(jobs.map((job) => ({ type: 'tool_use', id: job.tool_use_id, name: 'Bash', input: { command: 'sleep 1', run_in_background: true } })))
  for (const job of jobs) system('task_started', { ...job, description: 'Wait', is_backgrounded: true, task_type: 'local_bash' })
  system('background_tasks_changed', { tasks: jobs.map((job) => ({ task_id: job.task_id, task_type: 'local_bash' })) })
  for (const job of jobs) hear([{ type: 'tool_result', tool_use_id: job.tool_use_id, content: 'Command running in background with ID: ' + job.task_id }])
  return jobs
}
/** Reports each shell's end; setFirst writes the live set, which only leaves the shell out, before the end itself. */
const ended = (jobs, { setFirst = false, updated = 'completed', notified = 'completed' } = {}) => jobs.forEach((job, index) => {
  const live = () => system('background_tasks_changed', { tasks: jobs.slice(index + 1).map((left) => ({ task_id: left.task_id, task_type: 'local_bash' })) })
  if (setFirst) live()
  system('task_updated', { task_id: job.task_id, run_id: job.run_id, patch: { status: updated } })
  system('task_notification', { ...job, status: notified, summary: notified })
  if (!setFirst) live()
})
system('init', { model: 'claude-sonnet', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_response' && waiting && message.response.request_id === waiting.id) {
    const behavior = message.response.subtype === 'success' ? message.response.response.behavior : 'error'
    log('answers.log', waiting.id + ' ' + behavior)
    emit({ type: 'control_response', response: { request_id: waiting.id } })
    const then = waiting.then
    waiting = null
    return then(behavior)
  }
  if (message.type !== 'user') return
  n += 1
  const text = String(message.message.content[0].text)
  const done = () => emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  if (n > 1) system('init', { model: 'claude-sonnet', permissionMode: 'default' })
  hear([{ type: 'text', text }])
  if (text === 'watch' || text === 'forever') {
    const jobs = background(['bg'], false)
    finish('WATCHING ')
    done()
    if (text === 'watch') setTimeout(() => { ended(jobs); selfTurn('WOKE') }, 400)
  } else if (text === 'pair') {
    // Two tasks end together: Claude reports both, then opens one turn for each.
    const jobs = background(['one', 'two'], true)
    finish('PAIR ')
    done()
    setTimeout(() => {
      ended(jobs)
      selfTurn('ONE', { origin: noticeOf(jobs[0]), then: () => selfTurn('TWO', { origin: noticeOf(jobs[1]) }) })
    }, 400)
  } else if (text === 'gate' || text === 'gate-set-first') {
    // The task ends while Claude answers the next message.
    pendingJob = background(['gate'], true)
    pendingJob.setFirst = text === 'gate-set-first'
    finish('GATED ')
    done()
  } else if (text === 'stop' || text === 'stop-set-first') {
    // Claude stops its own task: it is reported stopped and no turn of Claude's own follows.
    ended(background(['stop'], true), { setFirst: text === 'stop-set-first', updated: 'killed', notified: 'stopped' })
    finish('STOPPED')
    done()
  } else if (text === 'agent') {
    // A background subagent that keeps writing its own messages after the parent's result and never ends.
    const call = 'toolu_agent_' + n, task = 'agent-' + n
    say([{ type: 'tool_use', id: call, name: 'Agent', input: { description: 'Long watch', prompt: 'go', run_in_background: true } }])
    system('task_started', { task_id: task, tool_use_id: call, description: 'Long watch', is_backgrounded: true, task_type: 'local_agent' })
    hear([{ type: 'tool_result', tool_use_id: call, content: 'started in background' }])
    finish('DELEGATED')
    done()
    setTimeout(() => say([{ type: 'text', text: 'child still working' }], call), 300)
  } else if (text === 'late' || text === 'late-plan' || text === 'late-question') {
    finish('IDLE')
    done()
    setTimeout(() => selfTurn('LATE', text === 'late-plan' ? { tool: 'ExitPlanMode', input: { plan: 'Do it' } }
      : text === 'late-question' ? { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'Which', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] } } : {}), 300)
  } else {
    const jobs = pendingJob
    pendingJob = null
    if (jobs) ended(jobs, { setFirst: jobs.setFirst })
    finish('RAN ' + text + ' ')
    done()
    if (jobs) selfTurn('GATE', { origin: noticeOf(jobs[0]) })
  }
})
`

describe('retained Claude session: a background task that ends after the turn\'s result', () => {
  let root: string, bridge: BridgeServer, capped: BridgeServer, unwatched: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-background-task-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    const start = async (name: string, env: Record<string, string> = {}) => await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, name), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin, ...env }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
    ;[bridge, capped, unwatched] = await Promise.all([
      start('state'),
      start('capped', { CLAUDE_BACKGROUND_HOLD_MS: String(HOLD_MS) }),
      start('unwatched', { BRIDGE_INTERACTION_POLICY: 'unattended-allow' }),
    ])
  }, 60_000)
  afterAll(async () => {
    await Promise.all([bridge?.close(), capped?.close(), unwatched?.close()])
    await rm(root, { recursive: true, force: true })
  })

  const call = async (on: BridgeServer, path: string, body?: unknown) => await fetch(`${on.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const pause = async (ms: number) => await new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (what: string, met: () => boolean | Promise<boolean>, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs
    while (!await met()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
      await pause(25)
    }
  }

  const open: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    for (const close of open.splice(0)) await close()
  })

  const session = async (on = bridge, policy: string | null = 'unattended-allow') => {
    const id = `background-${++counter}`
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call(on, '/v1/sessions', { id, model: MODEL, cwd, ...(policy === null ? {} : { interaction_policy: policy }) })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    open.push(async () => await call(on, `/v1/sessions/${id}/close`, {}))
    return { id, cwd, on }
  }
  type Session = Awaited<ReturnType<typeof session>>

  /** Admits one turn and follows its events until it ends or the test does. */
  const begin = async ({ id, on }: Session, message: string) => {
    const n = ++counter
    const started = await call(on, `/v1/sessions/${id}/turns`, { message, turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}` })
    expect(started.status, `turn ${JSON.stringify(message)}: ${await started.clone().text()}`).toBe(202)
    const run = (await started.json() as Record<string, any>).run
    const runId = String(run.id)
    const ref = { runId, provider: run.provider, environmentId: run.environmentId, sessionId: id, executionId: run.executionId, requestDigest: run.requestDigest }
    const events: Record<string, any>[] = []
    const controller = new AbortController()
    const reading = (async () => {
      const response = await fetch(`${on.url}/v1/runs/${encodeURIComponent(runId)}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          let event: Record<string, any>
          try { event = JSON.parse(line.slice(5)) } catch { continue }
          const inner = event.event ?? event
          events.push({ ...inner, at: Date.now() })
          if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) return
        }
      }
    })().catch((error: unknown) => { if (!controller.signal.aborted) throw error })
    const snapshot = async () => await (await call(on, `/v1/runs/${encodeURIComponent(runId)}`)).json() as { terminal?: boolean; status?: string }
    open.unshift(async () => {
      controller.abort()
      if (!(await snapshot()).terminal)
        await call(on, `/v1/runs/${encodeURIComponent(runId)}/cancel?wait_ms=5000`, {})
    })
    const text = () => events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text').map((event) => String(event.part.text)).join('')
    return {
      runId, ref, events, snapshot, text,
      waits: () => events.filter((event) => event.type === 'tool-heartbeat'),
      settled: async () => {
        await Promise.race([reading, pause(20_000)])
        await until(`run ${runId} to end; events: ${JSON.stringify(events.map((event) => event.type))}`, async () => (await snapshot()).terminal === true, 5_000)
        return { run: (await snapshot()).status, text: text() }
      },
    }
  }
  const turn = async (on: Session, message: string) => await (await begin(on, message)).settled()
  const steer = async ({ id, on }: Session, run: Awaited<ReturnType<typeof begin>>, message: string) => {
    const response = await call(on, `/v1/sessions/${id}/steer`, { operationId: `${id}-steer-${++counter}`, run: run.ref, message })
    return { http: response.status, ...await response.json() as { status: string; message?: string } }
  }

  const lines = (cwd: string, file: string) => existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), 'utf8') : ''
  const answers = (cwd: string) => lines(cwd, 'answers.log')

  it('keeps the turn open until Claude\'s own turn after the task ends, so the next message is admitted', async () => {
    const on = await session()
    const watched = await turn(on, 'watch')
    expect(watched.run).toBe('done')
    // The turn Claude started when the task ended is part of the caller's turn, and its permission was answered.
    expect(watched.text).toBe('WATCHING WOKE:allow')
    expect(answers(on.cwd)).toBe('perm-WOKE allow\n')
    // The recorded boundary is the one Claude is at, so the next message is a turn, not a boundary_mismatch.
    expect((await turn(on, 'next')).text).toBe('RAN next ')
  }, 60_000)

  it('says in the run\'s events that only a background task holds the turn, and says it again before a reader calls it silent', async () => {
    const on = await session()
    const held = await begin(on, 'forever')
    await until('the turn to say it waits for its background task', () => held.waits().length >= 1, 5_000)
    await until('the turn to say so again', () => held.waits().length >= 2, SILENT_AFTER_MS / 2)
    const [first, second] = held.waits()
    const job = held.events.find((event) => event.type === 'message.part.updated' && event.part?.tool === 'Bash')
    // The heartbeat names the tool call that started the task, whose part says the call itself has returned.
    expect(first).toMatchObject({ toolName: 'Bash', partId: job!.part.id })
    expect(held.events.findLast((event) => event.part?.id === job!.part.id)!.part.state.status).toBe('completed')
    expect(second!.elapsedMs).toBeGreaterThan(first!.elapsedMs)
    expect(second!.at - first!.at).toBeLessThan(SILENT_AFTER_MS / 2)
    // No limit of the Bridge's own ends the turn under the task.
    expect(await held.snapshot()).toMatchObject({ status: 'running', terminal: false })
  }, 60_000)

  it('delivers messages to the same Claude process while a task that never ends runs, in order, and the task lives on', async () => {
    const on = await session()
    const held = await begin(on, 'forever')
    await until('the first answer', () => held.text().includes('WATCHING'))
    expect(await steer(on, held, 'first')).toMatchObject({ http: 200, status: 'accepted' })
    expect(await steer(on, held, 'second')).toMatchObject({ http: 200, status: 'accepted' })
    await until('both answers', () => held.text().includes('RAN second'))
    expect(held.text()).toBe('WATCHING RAN first RAN second ')
    expect(lines(on.cwd, 'starts.log')).toBe('start\n')
    // Claude is idle again and the task still holds the turn, which says so again.
    const answered = held.events.findLastIndex((event) => event.type === 'message.part.updated' && event.part?.type === 'text')
    const waits = () => held.events.slice(answered + 1).filter((event) => event.type === 'tool-heartbeat')
    await until('the turn to say the task still runs', () => waits().length > 0, 5_000)
    expect(waits()[0]!.partId).toBe(held.waits()[0]!.partId)
    expect(await held.snapshot()).toMatchObject({ status: 'running', terminal: false })
  }, 60_000)

  // Claude 2.1.358 writes the end before the live set; the order is not promised, so the other one must do as well.
  it.each(['gate', 'gate-set-first'])('keeps Claude\'s own turn in the run when the task ends while Claude answers a message: %s', async (message) => {
    const on = await session()
    const held = await begin(on, message)
    await until('the first answer', () => held.text().includes('GATED'))
    expect(await steer(on, held, 'race')).toMatchObject({ http: 200, status: 'accepted' })
    const ended = await held.settled()
    expect(ended.run).toBe('done')
    // One turn for the message and one for the ended task; the second one's command was answered by the policy.
    expect(ended.text).toBe('GATED RAN race GATE:allow')
    expect(answers(on.cwd)).toBe('perm-GATE allow\n')
    expect((await turn(on, 'next')).text).toBe('RAN next ')
    expect(lines(on.cwd, 'starts.log')).toBe('start\n')
  }, 60_000)

  it('keeps both of Claude\'s own turns in the run when two tasks end together', async () => {
    const on = await session()
    const ended = await turn(on, 'pair')
    expect(ended).toEqual({ run: 'done', text: 'PAIR ONE:allowTWO:allow' })
    expect(answers(on.cwd)).toBe('perm-ONE allow\nperm-TWO allow\n')
    expect((await turn(on, 'next')).text).toBe('RAN next ')
  }, 60_000)

  it.each(['stop', 'stop-set-first'])('ends the turn at once when Claude stopped the task itself, since no turn of its own follows: %s', async (message) => {
    const on = await session()
    const startedAt = Date.now()
    expect(await turn(on, message)).toEqual({ run: 'done', text: 'STOPPED' })
    expect(Date.now() - startedAt).toBeLessThan(8_000)
  }, 60_000)

  it('settles a held turn at the operator\'s limit when the task outlives it', async () => {
    const on = await session(capped)
    const startedAt = Date.now()
    const held = await turn(on, 'forever')
    expect(held.run).toBe('done')
    expect(held.text).toBe('WATCHING ')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(HOLD_MS - 100)
    expect((await turn(on, 'next')).text).toBe('RAN next ')
  }, 60_000)

  it('settles at the operator\'s limit while a background subagent keeps writing its own messages', async () => {
    const on = await session(capped)
    const startedAt = Date.now()
    const held = await turn(on, 'agent')
    expect(held.run).toBe('done')
    expect(held.text).toBe('DELEGATED')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(HOLD_MS - 100)
  }, 60_000)

  // A prompt outside any turn has no caller to read it; who answers it is still the policy's to say.
  it.each([
    ['late', 'unattended-allow', 'allow'],
    ['late-plan', 'unattended-allow', 'allow'],
    ['late-question', 'unattended-allow', 'deny'],
    ['late', 'unattended-deny', 'deny'],
    ['late', null, 'deny'],
  ])('answers what Claude asks outside any turn as the policy says: %s under %s is %s', async (message, policy, answer) => {
    const on = await session(bridge, policy)
    expect((await turn(on, message)).text).toBe('IDLE')
    await until('Claude\'s request to be answered', () => answers(on.cwd) !== '', 5_000)
    expect(answers(on.cwd)).toBe(`perm-LATE ${answer}\n`)
  }, 60_000)

  // The operator of a Bridge nobody watches sets the policy there; its callers create every session `interactive`.
  it.each([
    { setting: 'BRIDGE_INTERACTION_POLICY=unattended-allow', on: () => unwatched, answer: 'allow' },
    { setting: 'no BRIDGE_INTERACTION_POLICY', on: () => bridge, answer: 'deny' },
  ])('answers a command of a session that Claude woke by itself with $answer under $setting', async ({ on: chosen, answer }) => {
    const on = await session(chosen(), 'interactive')
    expect((await turn(on, 'late')).text).toBe('IDLE')
    await until('Claude\'s request to be answered', () => answers(on.cwd) !== '', 5_000)
    expect(answers(on.cwd)).toBe(`perm-LATE ${answer}\n`)
  }, 60_000)
})
