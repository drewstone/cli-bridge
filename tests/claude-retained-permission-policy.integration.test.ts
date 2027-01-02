/**
 * A retained Claude Code session through the real Bridge listener and a real stream-json process
 * that asks permission before it writes. No model is called. Covers the three answerers of a
 * permission prompt: the Bridge under `interaction_policy: unattended-allow` (session default or
 * per turn), the Bridge denying a prompt the turn did not admit, and an interactive caller.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { agentStructuredOutputResultSchema, canonicalCandidateDigest, interactionResponseCommandDigest } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-permission-policy'
const MODEL = 'claude-code/anthropic/sonnet'

// One retained process: each user message asks to Write <cwd>/<file>, waits for the answer,
// echoes the consumed control_response as Claude does, writes only when allowed, then answers.
const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.326 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const schemaIndex = process.argv.indexOf('--json-schema')
const schema = schemaIndex < 0 ? null : JSON.parse(process.argv[schemaIndex + 1])
const session = '00000000-0000-4000-8000-000000000372'
let pending = null, n = 0
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet' })
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  fs.appendFileSync(path.join(process.cwd(), 'claude-stdin.log'), [message.type, message.response && message.response.subtype, message.response && message.response.request_id].join(' ') + '\n')
  if (message.type === 'user') {
    n += 1
    const file = String(message.message.content[0].text).match(/write (\S+)/)[1]
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
    pending = { id: 'perm-' + n, file }
    emit({ type: 'control_request', request_id: pending.id, request: { subtype: 'can_use_tool', tool_name: 'Write',
      input: { file_path: path.join(process.cwd(), file), content: 'written' } } })
  } else if (message.type === 'control_response' && pending && message.response.request_id === pending.id) {
    emit({ type: 'control_response', response: { request_id: pending.id } })
    const allowed = message.response.subtype === 'success' && message.response.response.behavior === 'allow'
    if (allowed) fs.writeFileSync(path.join(process.cwd(), pending.file), 'written')
    const text = allowed ? 'WROTE' : 'REFUSED'
    const large = { 'long-list': { rows: Array.from({ length: 2000 }, (_, id) => ({ id })) }, 'long-text': { report: 'x'.repeat(20000) },
      'too-large': { report: 'x'.repeat(1200000) }, 'too-large-together': { rows: Array.from({ length: 70 }, () => 'x'.repeat(16000)) } }[pending.file]
    const structured = schema?.properties?.written?.type === 'boolean' && pending.file !== 'missing-schema-output'
      ? { structured_output: pending.file === 'invalid-schema-output' ? [] : { written: allowed, ...large } } : {}
    emit({ type: 'assistant', uuid: 'a-' + n, message: { id: 'm-' + n, model: 'claude-sonnet', content: [{ type: 'text', text }] } })
    emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false,
      usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0, ...structured })
    pending = null
  }
})
`

describe('retained Claude session: who answers a permission prompt', () => {
  let root: string, bridge: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-permission-policy-')))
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

  /**
   * Read a run's canonical events as they arrive, until its terminal `status` event (the stream
   * itself stays open for later readers); `onEvent` may answer an interaction. Then wait for the
   * durable snapshot to report the terminal state.
   */
  const settle = async (runId: string, cwd: string, onEvent?: (event: Record<string, any>) => Promise<void>) => {
    const events: Array<Record<string, any>> = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 45_000)
    try {
      const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, {
        headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal,
      })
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
          events.push(event)
          await onEvent?.(event)
          const inner = event.event ?? event
          if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) break reading
        }
      }
    } catch (error) {
      // The deadline ends the read; the snapshot check below reports what arrived.
      if (!controller.signal.aborted) throw error
    } finally {
      clearTimeout(deadline)
      controller.abort()
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      const snapshot = await (await call(`/v1/runs/${encodeURIComponent(runId)}`)).json() as { terminal?: boolean; status?: string }
      if (snapshot.terminal) return { events, status: snapshot.status }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const stdin = await readFile(join(cwd, 'claude-stdin.log'), 'utf8').catch(() => '(none)')
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => (event.event ?? event).type))}; claude stdin: ${JSON.stringify(stdin)}`)
  }

  // A retained session holds its executor slot for its whole life; close each one with its test.
  const open: string[] = []
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })

  const session = async (policy?: string, providerOptions?: Record<string, unknown>) => {
    const id = `permission-policy-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, ...(policy ? { interaction_policy: policy } : {}),
      ...(providerOptions ? { provider_options: providerOptions } : {}) })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  const turn = async (id: string, file: string, extra: Record<string, unknown> = {}) => {
    const n = ++counter
    const response = await call(`/v1/sessions/${id}/turns`, {
      message: `write ${file}`, turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}`, ...extra,
    })
    const body = await response.json() as Record<string, any>
    expect(response.status, JSON.stringify(body)).toBeLessThan(300)
    return String(body.run.id)
  }

  const kinds = (events: Array<Record<string, any>>) => events.map((event) => event.event ?? event)

  it('advertises Claude native sessions for claude-code', async () => {
    const document = await (await call(`/v1/capabilities?model=${encodeURIComponent(MODEL)}`)).json() as Record<string, any>
    expect(document.interactions?.kinds).toContain('permission')
    expect(document.structuredOutput).toEqual({ jsonSchema: true })
  })

  it('binds a native schema at session admission and refuses a missing structured result', async () => {
    const schema = { type: 'object', properties: { written: { type: 'boolean' } },
      required: ['written'], additionalProperties: false }
    const { id, cwd } = await session('unattended-allow', { outputSchema: schema })
    const runId = await turn(id, 'schema-result')
    const { events, status } = await settle(runId, cwd)
    expect(status).toBe('done')
    expect(events.filter((event) => event.event?.event?.type === 'structured_output'))
      .toMatchObject([{ runId }])
    expect(kinds(events).filter((event) => event.type === 'raw' && event.event?.type === 'structured_output'))
      .toMatchObject([{ event: { data: { schemaDigest: canonicalCandidateDigest(schema), value: { written: true } } } }])
    const override = await call(`/v1/sessions/${id}/turns`, {
      message: 'write forbidden', turn_id: 'schema-override', run_id: 'schema-override',
      provider_options: { outputSchema: schema },
    })
    expect(override.status).toBe(400)
    expect(existsSync(join(cwd, 'forbidden'))).toBe(false)
    await call(`/v1/sessions/${id}/close`, {})
    for (const outcome of ['missing-schema-output', 'invalid-schema-output']) {
      const rejected = await session('unattended-allow', { outputSchema: schema })
      const refused = await settle(await turn(rejected.id, outcome), rejected.cwd)
      expect(refused.status).toBe('error')
      expect(kinds(refused.events).some((event) => event.type === 'raw' && event.event?.type === 'structured_output')).toBe(false)
      await call(`/v1/sessions/${rejected.id}/close`, {})
    }
  }, 60_000)

  it('gives a structured result whole when it is past a list or text limit, and fails the turn in plain words when no event can hold it', async () => {
    const schema = { type: 'object', properties: { written: { type: 'boolean' }, rows: { type: 'array' }, report: { type: 'string' } }, required: ['written'] }
    const { id, cwd } = await session('unattended-allow', { outputSchema: schema })
    const results = (events: Array<Record<string, any>>) => kinds(events)
      .filter((event) => event.type === 'raw' && event.event?.type === 'structured_output').map((event) => event.event.data)
    const large = { 'long-list': { written: true, rows: Array.from({ length: 2000 }, (_, row) => ({ id: row })) },
      'long-text': { written: true, report: 'x'.repeat(20_000) } }
    for (const [file, answer] of Object.entries(large)) {
      const { events, status } = await settle(await turn(id, file), cwd)
      expect.soft(status, file).toBe('done')
      expect.soft(results(events), file).toEqual([{ schemaDigest: canonicalCandidateDigest(schema), value_json: JSON.stringify(answer) }])
      // What a program reads with the contract's own reader is the value itself.
      expect.soft(results(events).map((result) => agentStructuredOutputResultSchema.safeParse(result).data), file)
        .toEqual([{ schemaDigest: canonicalCandidateDigest(schema), value: answer }])
    }
    // One text past an event, and texts that each pass but together do not.
    const tooLarge = { 'too-large': { answer: { written: true, report: 'x'.repeat(1_200_000) }, size: '1,200' },
      'too-large-together': { answer: { written: true, rows: Array.from({ length: 70 }, () => 'x'.repeat(16_000)) }, size: '1,120' } }
    for (const [file, { answer, size }] of Object.entries(tooLarge)) {
      const { events, status } = await settle(await turn(id, file), cwd)
      expect.soft(status, file).toBe('error')
      expect.soft(results(events), file).toEqual([])
      const detail = String(kinds(events).filter((event) => event.type === 'status').at(-1)?.detail)
      expect.soft(detail.replace(/,\d{3} bytes/u, ',000 bytes'), file).toBe(`structured_output_too_large: the structured answer takes ${size},000 bytes in an event, `
        + "and one event holds at most 1,048,576; the whole answer is in this turn's text")
      const parts = new Map(kinds(events).filter((event) => event.type === 'message.part.updated' && event.part.type === 'text')
        .map((event) => [event.part.id, event.part.text as string]))
      expect.soft([...parts.values()].join('').endsWith(JSON.stringify(answer)), `the whole answer as text: ${file}`).toBe(true)
    }
    // The session is still open, and the next turn has its result.
    const next = await settle(await turn(id, 'after-too-large'), cwd)
    expect.soft(next.status).toBe('done')
    expect.soft(results(next.events)).toEqual([{ schemaDigest: canonicalCandidateDigest(schema), value: { written: true } }])
  }, 60_000)

  it('answers every prompt with allow under a session unattended-allow policy', async () => {
    const { id, cwd } = await session('unattended-allow')
    const { events, status } = await settle(await turn(id, 'session-policy.txt'), cwd)
    expect(status, JSON.stringify(kinds(events).filter((event) => event.type === 'status' || event.type === 'warning'))).toBe('done')
    expect(existsSync(join(cwd, 'session-policy.txt'))).toBe(true)
    expect(kinds(events).some((event) => event.type === 'interaction')).toBe(false)
    expect(kinds(events)).toContainEqual(expect.objectContaining({ type: 'warning', code: 'interaction_answered_by_policy' }))
  }, 60_000)

  it('lets one turn name unattended-allow on an interactive session', async () => {
    const { id, cwd } = await session()
    const { events, status } = await settle(await turn(id, 'turn-policy.txt', { interaction_policy: 'unattended-allow' }), cwd)
    expect(status, JSON.stringify(kinds(events).filter((event) => event.type === 'status' || event.type === 'warning'))).toBe('done')
    expect(existsSync(join(cwd, 'turn-policy.txt'))).toBe(true)
  }, 60_000)

  it('denies a prompt the turn did not admit and writes nothing', async () => {
    const { id, cwd } = await session()
    const { events } = await settle(await turn(id, 'denied.txt', { interactions: { permission: false } }), cwd)
    expect(existsSync(join(cwd, 'denied.txt'))).toBe(false)
    expect(kinds(events)).toContainEqual(expect.objectContaining({ type: 'warning', code: 'interaction_not_requested' }))
  }, 60_000)

  it('publishes the prompt to an interactive caller, whose allow writes the file', async () => {
    const { id, cwd } = await session()
    const runId = await turn(id, 'interactive.txt', { interactions: { permission: true } })
    let answered = false
    const { events, status } = await settle(runId, cwd, async (event) => {
      const inner = event.event ?? event
      if (inner.type !== 'interaction' || answered) return
      answered = true
      const request = inner.request
      const binding = { ...request.binding, requestDigest: request.requestDigest }
      const response = { id: String(request.id), outcome: 'accepted' as const, data: { grant: ['allow_once'] } }
      const reply = await call(`/v1/runs/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(request.id)}/respond`, {
        operationId: canonicalCandidateDigest({ kind: 'test-allow', binding }),
        binding,
        response,
        commandDigest: interactionResponseCommandDigest({ binding, response }),
      })
      expect(reply.status, await reply.clone().text()).toBeLessThan(300)
    })
    expect(answered).toBe(true)
    expect(status, JSON.stringify(kinds(events).filter((event) => event.type === 'status' || event.type === 'warning'))).toBe('done')
    expect(existsSync(join(cwd, 'interactive.txt'))).toBe(true)
  }, 60_000)
})
