/**
 * A retained Codex session through the real Bridge listener: plan mode per turn, the question Codex asks while
 * planning, the decision on a finished plan, and an image handed to Codex as its own image input. The server is
 * tests/fixtures/codex-app-server.cjs, which speaks what Codex 0.177.4 was measured to speak: `collaborationMode`
 * on `turn/start` kept by the thread, `item/tool/requestUserInput` in plan mode only, a `plan` item ending the
 * planning turn with no request of Codex's own, and `image` input items. No model is called.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { canonicalCandidateDigest, interactionResponseCommandDigest } from '@tangle-network/agent-interface'

const BEARER = 'codex-retained-interaction-kinds'
const MODEL = 'codex/tangle/canary-echo'
const FIXTURE = join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PLAN_MODE = { mode: 'plan', settings: { model: 'fixture-model', reasoning_effort: null, developer_instructions: null } }

type Event = Record<string, any>
type Answer = { outcome: 'accepted' | 'declined'; data?: Record<string, unknown> }

describe('retained Codex session: question and plan interactions, plan mode and image input', () => {
  let root: string, origin: string, bridge: ChildProcess, stopped: Promise<unknown>
  let counter = 0
  const open: string[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'codex-interaction-kinds-')))
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'work'))
    await mkdir(join(root, 'codex-home'))
    const bin = join(root, 'bin', 'codex')
    await writeFile(bin, `#!${process.execPath}\n${await readFile(FIXTURE, 'utf8')}`, { mode: 0o700 })
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
    vi.stubEnv('TANGLE_API_KEY', 'router-key-for-the-fixture')
    vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
    // Run the real Bridge in a separate process, with an ephemeral loopback listener.
    bridge = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
      const {startServer, loadConfig} = await import(process.argv[1]);
      const server = await startServer({config: {...loadConfig(), port: 0}, quiet: true});
      process.send(server.url);
    `, new URL('../src/server.ts', import.meta.url).href], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin },
    })
    stopped = once(bridge, 'exit')
    const [url] = await Promise.race([once(bridge, 'message', {signal: AbortSignal.timeout(45_000)}),
      stopped.then(() => { throw new Error('Bridge exited before it published its listener') })])
    origin = String(url)
  }, 60_000)
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })
  afterAll(async () => {
    if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill('SIGTERM')
      await stopped
    }
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const session = async (policy = 'interactive') => {
    const id = `codex-kinds-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work', 'session-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: policy })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  /** What the Bridge asked of Codex to start each turn, in order. */
  const turnStarts = async (cwd: string) => (await readFile(join(cwd, 'codex-fixture.log'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Event).filter((entry) => entry.method === 'turn/start').map((entry) => entry.params as Event)

  /**
   * One turn: read its canonical events until the terminal status, answering each interaction with `answer`,
   * then return the events and the reply text, one entry per message part.
   */
  const turn = async (id: string, body: Record<string, unknown>, answer?: (request: Event) => Answer) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, { turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}`, ...body })
    const startedBody = await started.json() as Event
    if (started.status >= 300) return { status: started.status, error: startedBody.error, events: [] as Event[], text: [] as string[] }
    const runId = String(startedBody.run.id)
    const events: Event[] = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 45_000)
    try {
      const response = await fetch(`${origin}/v1/runs/${encodeURIComponent(runId)}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      reading: for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          let event: Event
          try { event = JSON.parse(line.slice(5)) } catch { continue }
          const inner = event.type === 'raw' ? event : event.event ?? event
          events.push(inner)
          if (inner.type === 'interaction' && answer) {
            const request = inner.request
            const binding = { ...request.binding, requestDigest: request.requestDigest }
            const reply = { id: String(request.id), ...answer(request) }
            const sent = await call(`/v1/runs/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(request.id)}/respond`, {
              operationId: canonicalCandidateDigest({ kind: 'test-answer', binding }), binding, response: reply,
              commandDigest: interactionResponseCommandDigest({ binding, response: reply as never }),
            })
            expect(sent.status, await sent.clone().text()).toBeLessThan(300)
          }
          if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) break reading
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      clearTimeout(deadline)
      controller.abort()
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      const snapshot = await (await call(`/v1/runs/${encodeURIComponent(runId)}`)).json() as { terminal?: boolean; status?: string }
      if (snapshot.terminal) {
        const parts = new Map<string, string>()
        for (const event of events) if (event.type === 'message.part.updated' && event.part?.type === 'text') parts.set(String(event.part.id), String(event.part.text))
        return { status: started.status, run: snapshot.status, events, text: [...parts.values()] }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => event.type))}`)
  }
  const shown = (events: Event[]) => JSON.stringify(events.filter((event) => event.type !== 'raw'))

  it('advertises the question and plan kinds with select and text answers', async () => {
    const document = await (await call(`/v1/capabilities?model=${encodeURIComponent(MODEL)}`)).json() as Event
    expect(document.interactions).toMatchObject({ kinds: ['permission', 'question', 'plan'], answerFieldTypes: ['select', 'text'], replay: true, responseIdempotency: true })
  })

  it('returns MCP form content under the original field names even when the reply order differs', async () => {
    const { id } = await session()
    const answered = await turn(id, { message: 'form', interactions: { question: true } }, (request) => {
      expect(request.answerSpec.fields.map((field: Event) => field.name)).toEqual(['release', 'note'])
      return { outcome: 'accepted', data: { note: 'ship this one', release: ['beta'] } }
    })
    expect(answered.run, shown(answered.events)).toBe('done')
    expect(answered.events).toContainEqual(expect.objectContaining({
      type: 'raw', event: { kind: 'unknown', name: 'mcpServer/elicitation/request', disposition: 'notice' },
    }))
    expect(JSON.parse(answered.text[0]!)).toEqual({
      action: 'accept', content: { release: 'beta', note: 'ship this one' }, _meta: null,
    })
    const declined = await turn(id, { message: 'form', interactions: { question: true } }, () => ({ outcome: 'declined' }))
    expect(JSON.parse(declined.text[0]!)).toEqual({ action: 'decline', content: null, _meta: null })
  }, 60_000)

  it('publishes the question Codex asks while planning and hands the answer back under the question id', async () => {
    const { id, cwd } = await session()
    const requests: Event[] = []
    const asked = await turn(id, { message: 'ask color', interactions: { question: true }, provider_options: { permissionMode: 'plan' } }, (request) => {
      requests.push(request)
      return { outcome: 'accepted', data: { q1: ['Blue'] } }
    })
    expect(asked.run, shown(asked.events)).toBe('done')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ kind: 'question', title: 'Color', body: 'Which color?' })
    expect(requests[0]!.answerSpec.fields).toMatchObject([{ type: 'select', name: 'q1', label: 'Which color?', required: true, allowCustom: true,
      options: [{ value: 'Blue', label: 'Blue', description: 'the blue one' }, { value: 'Red', label: 'Red', description: 'the red one' }] }])
    expect(asked.text).toEqual(['ANSWERED {"color":{"answers":["Blue"]}}'])

    // The thread stays in plan mode, so the next planning turn names no mode; a declined question is handed back empty.
    const declined = await turn(id, { message: 'ask color', interactions: { question: true }, provider_options: { permissionMode: 'plan' } }, () => ({ outcome: 'declined' }))
    expect(declined.text).toEqual(['ANSWERED {"color":{"answers":[]}}'])
    // A turn that did not admit questions gets none, and Codex is still answered.
    const unasked = await turn(id, { message: 'ask color', interactions: { permission: true }, provider_options: { permissionMode: 'plan' } })
    expect(unasked.text).toEqual(['ANSWERED {"color":{"answers":[]}}'])
    expect(unasked.events.filter((event) => event.type === 'warning')).toMatchObject([{ code: 'interaction_not_requested' }])
    // An ordinary turn leaves plan mode, where Codex has no question tool.
    expect((await turn(id, { message: 'ask color', interactions: { question: true } })).text).toEqual(['request_user_input is unavailable in Default mode'])
    expect((await turnStarts(cwd)).map((params) => params.collaborationMode ?? null)).toEqual([PLAN_MODE, null, null, { ...PLAN_MODE, mode: 'default' }])
  }, 60_000)

  it('settles a plan run whose whole planning turn is read at once, as on a loaded host', async () => {
    const { id, cwd } = await session()
    const ran = await turn(id, { message: 'plan burst.txt burst', interactions: { plan: true }, provider_options: { permissionMode: 'plan' } },
      () => ({ outcome: 'accepted', data: { decision: ['approve'] } }))
    // The answer to `turn/start` is acted on after the planning turn is over; it must not name that turn again.
    expect(ran.run, shown(ran.events)).toBe('done')
    expect(ran.text).toEqual(['Here is the plan.', 'IMPLEMENTED burst.txt'])
    expect(existsSync(join(cwd, 'burst.txt'))).toBe(true)
    // The session takes a further turn.
    expect((await turn(id, { message: 'remember fig' })).text).toEqual(['OK'])
  }, 80_000)

  it('holds a planning turn for the decision before anything is written, then implements an approved plan', async () => {
    const { id, cwd } = await session()
    const plans: Event[] = []
    const approved = await turn(id, { message: 'plan out.txt', interactions: { plan: true }, provider_options: { permissionMode: 'plan' } }, (request) => {
      plans.push({ ...request, fileExisted: existsSync(join(cwd, 'out.txt')) })
      return { outcome: 'accepted', data: { decision: ['approve'] } }
    })
    expect(approved.run, shown(approved.events)).toBe('done')
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ kind: 'plan', title: "Codex's plan is ready", body: '# Plan\n1. write out.txt', fileExisted: false })
    expect(plans[0]!.answerSpec.fields).toMatchObject([
      { type: 'select', name: 'decision', required: true, options: [{ value: 'approve' }, { value: 'reject' }] },
      { type: 'text', name: 'feedback' },
    ])
    const types = approved.events.map((event) => event.type)
    expect(types.indexOf('plan.submitted')).toBeGreaterThanOrEqual(0)
    expect(types.indexOf('plan.submitted')).toBeLessThan(types.indexOf('interaction'))
    expect(approved.events.find((event) => event.type === 'plan.submitted')!.plan).toMatchObject({ revision: 1, body: '# Plan\n1. write out.txt' })
    // One run carries the planning turn and, after approval, the turn that implements it outside plan mode.
    expect(approved.text).toEqual(['Here is the plan.', 'IMPLEMENTED out.txt'])
    expect(existsSync(join(cwd, 'out.txt'))).toBe(true)
    expect((await turn(id, { message: 'recall' })).run).toBe('done')
    expect((await turnStarts(cwd)).map((params) => [params.input[0].text, params.collaborationMode?.mode ?? null])).toEqual([
      ['plan out.txt', 'plan'], ['Implement the plan.', 'default'], ['recall', null],
    ])

    const invalid = await turn(id, { message: 'recall', provider_options: { permissionMode: 'bypass' } })
    expect(invalid.status).toBe(400)
  }, 60_000)

  it('keeps planning with the caller\'s feedback, and ends the run on a refusal without any', async () => {
    const { id, cwd } = await session()
    const plans: string[] = []
    const refused = await turn(id, { message: 'plan first.txt', interactions: { plan: true }, provider_options: { permissionMode: 'plan' } }, (request) => {
      plans.push(String(request.body))
      return plans.length === 1 ? { outcome: 'accepted', data: { decision: ['reject'], feedback: 'plan second.txt' } } : { outcome: 'declined' }
    })
    expect(refused.run, shown(refused.events)).toBe('done')
    expect(plans).toEqual(['# Plan\n1. write first.txt', '# Plan\n1. write second.txt'])
    expect(refused.events.filter((event) => event.type === 'plan.submitted').map((event) => event.plan.body)).toEqual(plans)
    expect(new Set(refused.events.filter((event) => event.type === 'interaction').map((event) => event.request.id)).size).toBe(2)
    expect(refused.text).toEqual(['Here is the plan.', 'Here is the plan.'])
    expect([existsSync(join(cwd, 'first.txt')), existsSync(join(cwd, 'second.txt'))]).toEqual([false, false])
    // The feedback went to Codex as the next planning turn; nothing was implemented.
    expect((await turnStarts(cwd)).map((params) => [params.input[0].text, params.collaborationMode?.mode ?? null])).toEqual([
      ['plan first.txt', 'plan'], ['plan second.txt', null],
    ])
  }, 60_000)

  it('decides a plan itself on an unattended session', async () => {
    const allowed = await session('unattended-allow')
    const implemented = await turn(allowed.id, { message: 'plan auto.txt', provider_options: { permissionMode: 'plan' } })
    expect(implemented.text, shown(implemented.events)).toEqual(['Here is the plan.', 'IMPLEMENTED auto.txt'])
    expect(implemented.events.filter((event) => event.type === 'warning')).toMatchObject([
      { code: 'interaction_answered_by_policy', message: 'plan interaction was answered allow by interaction_policy unattended-allow' }])
    expect(implemented.events.some((event) => event.type === 'interaction')).toBe(false)

    const denied = await session('unattended-deny')
    const planned = await turn(denied.id, { message: 'plan never.txt', provider_options: { permissionMode: 'plan' } })
    expect(planned.run, shown(planned.events)).toBe('done')
    expect(planned.text).toEqual(['Here is the plan.'])
    expect(planned.events.some((event) => event.type === 'plan.submitted')).toBe(true)
    expect(existsSync(join(denied.cwd, 'never.txt'))).toBe(false)
  }, 60_000)

  it('hands an image part to Codex as its own image input and refuses a path outside the workspace', async () => {
    const { id, cwd } = await session()
    await writeFile(join(cwd, 'pixel.png'), PNG)
    await writeFile(join(root, 'outside.png'), PNG)
    const described = await turn(id, { parts: [{ type: 'text', text: 'describe' }, { type: 'image', path: join(cwd, 'pixel.png') }] })
    expect(described.run, shown(described.events)).toBe('done')
    expect(described.text).toEqual([`IMAGE image/png ${PNG.length} bytes`])
    const outside = await turn(id, { parts: [{ type: 'text', text: 'describe' }, { type: 'image', path: join(root, 'outside.png') }] })
    expect(JSON.stringify(outside.error ?? outside.events.filter((event) => event.type === 'status'))).toContain('outside the session working directory')
    expect((await turn(id, { message: 'describe' })).text).toEqual(['NO IMAGE'])
    expect((await turnStarts(cwd)).map((params) => params.input.map((part: Event) => part.type))).toEqual([['text', 'image'], ['text']])
  }, 60_000)
})
