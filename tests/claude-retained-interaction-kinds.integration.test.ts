/**
 * A retained Claude Code session through the real Bridge listener and a real stream-json process that asks a
 * question, submits a plan from plan mode and reports the content blocks it was sent. No model is called.
 * The stand-in speaks what Claude Code 2.1.346 was measured to speak: `can_use_tool` for AskUserQuestion and
 * ExitPlanMode, answers read from `updatedInput.answers`, `set_permission_mode` answered and reported as a
 * `system` status line, and an approved plan leaving plan mode by itself.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { canonicalCandidateDigest, interactionResponseCommandDigest } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-interaction-kinds'
const MODEL = 'claude-code/anthropic/sonnet'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = '00000000-0000-4000-8000-000000000346'
let pending = null, n = 0, mode = 'default'
const finish = (text) => {
  // Claude streams its text as deltas (--include-partial-messages); the shared driver reads the text from them.
  emit({ type: 'stream_event', session_id: session, parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
  emit({ type: 'assistant', uuid: 'a-' + n, message: { id: 'm-' + n, model: 'claude-sonnet', content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
}
const ask = (tool, input) => {
  pending = { id: 'ask-' + n, tool }
  emit({ type: 'control_request', request_id: pending.id, request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: 'toolu_' + n } })
}
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet', permissionMode: mode })
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type === 'control_request' && message.request.subtype === 'set_permission_mode') {
    mode = message.request.mode
    fs.appendFileSync(path.join(process.cwd(), 'mode.log'), mode + ' before turn ' + (n + 1) + '\n')
    emit({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { mode } } })
    emit({ type: 'system', subtype: 'status', status: null, permissionMode: mode })
  } else if (message.type === 'user') {
    n += 1
    const content = message.message.content
    const text = String(content[0].text)
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
    if (text.startsWith('ask')) ask('AskUserQuestion', { questions: [
      { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] },
      { question: 'Which goals?', header: 'Goals', multiSelect: true, options: [{ label: 'Fast' }, { label: 'Cheap' }, { label: 'Good' }] } ] })
    else if (text.startsWith('plan')) ask('ExitPlanMode', { plan: '# Plan\n1. write plan.txt (mode ' + mode + ')' })
    else if (text.startsWith('blocks')) finish('BLOCKS ' + content.map((block) => block.type === 'image'
      ? ['image', block.source.type, block.source.media_type, Buffer.from(block.source.data, 'base64').length].join(':') : block.type).join(','))
    else finish('MODE ' + mode)
  } else if (message.type === 'control_response' && pending && message.response.request_id === pending.id) {
    emit({ type: 'control_response', response: { request_id: pending.id } })
    const decision = message.response.response
    const tool = pending.tool
    pending = null
    if (tool === 'AskUserQuestion') finish(decision.behavior === 'allow' ? 'ANSWERS ' + JSON.stringify(decision.updatedInput.answers) : 'DECLINED ' + decision.message)
    else if (decision.behavior === 'allow') {
      fs.writeFileSync(path.join(process.cwd(), 'plan.txt'), 'done')
      mode = 'default'
      emit({ type: 'system', subtype: 'status', status: null, permissionMode: mode })
      finish('APPROVED')
    } else finish('REJECTED ' + decision.message)
  }
})
`

describe('retained Claude session: question and plan interactions, plan mode and image input', () => {
  let root: string, bridge: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-interaction-kinds-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
  }, 60_000)
  afterAll(async () => {
    await bridge?.close()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const open: string[] = []
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })

  const session = async (policy = 'interactive') => {
    const id = `interaction-kinds-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: policy })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  /**
   * One turn: read its canonical events until the terminal status, answering each interaction with `answer`
   * (and recording what existed on disk when it arrived), then return the events and the reply text.
   */
  const turn = async (id: string, body: Record<string, unknown>,
    answer?: (request: Record<string, any>) => { outcome: 'accepted' | 'declined'; data?: Record<string, unknown> }) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, { turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}`, ...body })
    const startedBody = await started.json() as Record<string, any>
    if (started.status >= 300) return { status: started.status, error: startedBody.error, events: [] as Record<string, any>[], text: '' }
    const runId = String(startedBody.run.id)
    const events: Record<string, any>[] = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 45_000)
    try {
      const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal })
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
          let event: Record<string, any>
          try { event = JSON.parse(line.slice(5)) } catch { continue }
          const inner = event.event ?? event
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
        const text = events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text').map((event) => String(event.part.text)).join('')
        return { status: started.status, run: snapshot.status, events, text }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => event.type))}`)
  }

  it('advertises the question and plan kinds with select and text answers', async () => {
    const document = await (await call(`/v1/capabilities?model=${encodeURIComponent(MODEL)}`)).json() as Record<string, any>
    expect(document.interactions).toMatchObject({ kinds: ['permission', 'question', 'plan'], answerFieldTypes: ['select', 'text'], replay: true, responseIdempotency: true })
  })

  it('publishes AskUserQuestion as a question whose answers reach the runner under each question', async () => {
    const { id } = await session()
    const requests: Record<string, any>[] = []
    const asked = await turn(id, { message: 'ask', interactions: { question: true } }, (request) => {
      requests.push(request)
      return { outcome: 'accepted', data: { answer: ['Blue'], q2: ['Fast', 'Cheap'] } }
    })
    expect(asked.run, JSON.stringify(asked.events.filter((event) => event.type !== 'raw'))).toBe('done')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ kind: 'question', title: 'Which color?' })
    expect(requests[0]!.answerSpec.fields).toMatchObject([
      { type: 'select', name: 'answer', label: 'Which color?', required: true, allowCustom: true,
        options: [{ value: 'Red', label: 'Red' }, { value: 'Blue', label: 'Blue' }] },
      { type: 'select', name: 'q2', label: 'Which goals?', multi: true, options: [{ value: 'Fast' }, { value: 'Cheap' }, { value: 'Good' }] },
    ])
    expect(asked.text).toBe('ANSWERS {"Which color?":"Blue","Which goals?":"Fast, Cheap"}')

    // A caller that declines, and a turn that never admitted questions, both leave the runner without an answer.
    expect((await turn(id, { message: 'ask', interactions: { question: true } }, () => ({ outcome: 'declined' }))).text).toBe('DECLINED The user declined to answer.')
    const unasked = await turn(id, { message: 'ask', interactions: { permission: true } })
    expect(unasked.text).toBe('DECLINED The user declined to answer.')
    expect(unasked.events.filter((event) => event.type === 'warning')).toMatchObject([{ code: 'interaction_not_requested' }])
    expect(unasked.events.some((event) => event.type === 'interaction')).toBe(false)
  }, 60_000)

  it('runs a plan-mode turn, publishes the plan before anything is written, and carries approve or reject', async () => {
    const { id, cwd } = await session()
    const plans: Record<string, any>[] = []
    const rejected = await turn(id, { message: 'plan', interactions: { plan: true }, provider_options: { permissionMode: 'plan' } }, (request) => {
      plans.push({ ...request, fileExisted: existsSync(join(cwd, 'plan.txt')) })
      return { outcome: 'accepted', data: { decision: ['reject'], feedback: 'add tests first' } }
    })
    expect(rejected.run, JSON.stringify(rejected.events.filter((event) => event.type !== 'raw'))).toBe('done')
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ kind: 'plan', title: "Claude's plan is ready", body: '# Plan\n1. write plan.txt (mode plan)', fileExisted: false })
    expect(plans[0]!.answerSpec.fields).toMatchObject([
      { type: 'select', name: 'decision', required: true, options: [{ value: 'approve' }, { value: 'reject' }] },
      { type: 'text', name: 'feedback' },
    ])
    const types = rejected.events.map((event) => event.type)
    expect(types.indexOf('plan.submitted')).toBeGreaterThanOrEqual(0)
    expect(types.indexOf('plan.submitted')).toBeLessThan(types.indexOf('interaction'))
    expect(rejected.events.find((event) => event.type === 'plan.submitted')!.plan).toMatchObject({ revision: 1, body: '# Plan\n1. write plan.txt (mode plan)' })
    expect(rejected.text).toBe('REJECTED add tests first')
    expect(existsSync(join(cwd, 'plan.txt'))).toBe(false)

    // The next ordinary turn leaves plan mode; a plan turn enters it again, and approval lets the runner write.
    expect((await turn(id, { message: 'mode' })).text).toBe('MODE default')
    const approved = await turn(id, { message: 'plan', interactions: { plan: true }, provider_options: { permissionMode: 'plan' } },
      () => ({ outcome: 'accepted', data: { decision: ['approve'] } }))
    expect(approved.text).toBe('APPROVED')
    expect(existsSync(join(cwd, 'plan.txt'))).toBe(true)
    expect((await turn(id, { message: 'mode' })).text).toBe('MODE default')
    expect(readFileSync(join(cwd, 'mode.log'), 'utf8')).toBe('plan before turn 1\ndefault before turn 2\nplan before turn 3\n')

    const invalid = await turn(id, { message: 'mode', provider_options: { permissionMode: 'bypass' } })
    expect(invalid.status).toBe(400)
  }, 60_000)

  it('answers a plan and a question itself on an unattended session', async () => {
    const { id, cwd } = await session('unattended-allow')
    const planned = await turn(id, { message: 'plan', provider_options: { permissionMode: 'plan' } })
    expect(planned.text).toBe('APPROVED')
    expect(existsSync(join(cwd, 'plan.txt'))).toBe(true)
    expect(planned.events.filter((event) => event.type === 'warning')).toMatchObject([
      { code: 'interaction_answered_by_policy', message: 'plan interaction was answered allow by interaction_policy unattended-allow' }])
    const asked = await turn(id, { message: 'ask' })
    expect(asked.text).toBe('DECLINED The user declined to answer.')
    expect(asked.events.some((event) => event.type === 'interaction')).toBe(false)
  }, 60_000)

  it('hands an image part to the runner as an image block and refuses a path outside the workspace', async () => {
    const { id, cwd } = await session()
    await writeFile(join(cwd, 'pixel.png'), PNG)
    await writeFile(join(root, 'outside.png'), PNG)
    const described = await turn(id, { parts: [{ type: 'text', text: 'blocks' }, { type: 'image', path: join(cwd, 'pixel.png') }] })
    expect(described.run, JSON.stringify(described.events.filter((event) => event.type !== 'raw'))).toBe('done')
    expect(described.text).toBe(`BLOCKS text,image:base64:image/png:${PNG.length}`)
    const outside = await turn(id, { parts: [{ type: 'text', text: 'blocks' }, { type: 'image', path: join(root, 'outside.png') }] })
    expect(JSON.stringify(outside.error ?? outside.events.filter((event) => event.type === 'status'))).toContain('outside the session working directory')
    expect((await turn(id, { message: 'blocks' })).text).toBe('BLOCKS text')
  }, 60_000)
})
