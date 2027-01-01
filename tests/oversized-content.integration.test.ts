/**
 * An agent's content past the canonical event contract's limits, through the real Bridge listener and a real runner
 * process, over the same HTTP event stream a client reads. A failed command with a 100 KB log once ended the whole run
 * (`too_big` at `part.state.error`), and so could any text whose length the agent decides. The stand-in is a
 * `codex app-server` that writes the items Codex writes. No model is called.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CanonicalStreamEventSchema, type StreamEvent } from '@tangle-network/agent-interface'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { fitCanonicalEvent } from '../src/runs/fit-event.js'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'oversized-content'
const ID = 'oversized-content'
const LONG = 1_500_000
/** Deltas of one answer: more than an event together, with characters that take six bytes and four bytes in its JSON. */
const ESSAY: readonly (readonly [string, number])[] = [['0', 500_000], ['\u0001', 200_000], ['\u{1F600}', 150_000], ['3', 500_000]]

const stub = String.raw`
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(2)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const threadId = '019f3889-c05e-70c3-ae9f-000000000002'
const essay = ${JSON.stringify(ESSAY)}.map(([unit, count]) => unit.repeat(count))
let turns = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'thread/start') return send({ id, result: { thread: { id: threadId } } })
  if (method !== 'turn/start') return send({ id, result: {} })
  const turn = { id: 'turn-' + (++turns) }
  send({ id, result: { turn } })
  const item = (value) => send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: value } })
  const say = (delta) => send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta } })
  const text = params.input[0].text
  if (text === 'tools') {
    item({ type: 'commandExecution', id: 'failed', command: 'pnpm test', status: 'failed', exitCode: 1,
      aggregatedOutput: 'pnpm test\n' + 'x'.repeat(100_000) + '\nthe last line names the failing test' })
    item({ type: 'commandExecution', id: 'escaped', command: 'cat blob', status: 'failed', exitCode: 1, aggregatedOutput: '\u0001'.repeat(${LONG}) + 'tail' })
    item({ type: 'commandExecution', id: 'listed', command: 'cat big.log', status: 'completed', exitCode: 0, aggregatedOutput: 'y'.repeat(${LONG}) + 'end of the listing' })
    item({ type: 'mcpToolCall', id: 'written', server: 'files', tool: 'write', status: 'completed', result: 'ok', arguments: { path: 'report.md', content: 'z'.repeat(${LONG}) } })
    item({ type: 'mcpToolCall', id: 'edited', server: 'files', tool: 'edit', status: 'failed', error: 'e'.repeat(20_000) + 'no match',
      arguments: { file_path: 'report.md', edits: Array.from({ length: 20 }, () => 'z'.repeat(5_000)) } })
    item({ type: 'mcpToolCall', id: 'inserted', server: 'db', tool: 'insert', status: 'completed', result: 'ok', arguments: { rows: Array.from({ length: 5_000 }, (_, row) => row) } })
    item({ type: 'commandExecution', id: 'short', command: 'false', status: 'failed', exitCode: 2, aggregatedOutput: 'exit 2' })
  }
  if (text === 'essay') for (const delta of essay) say(delta)
  say('ANSWERED ' + text)
  send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
})
`

let root: string, bridge: BridgeServer

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'oversized-content-')))
  await mkdir(join(root, 'codex-home'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  const bin = join(root, 'codex.cjs')
  await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
  const cwd = await mkdtemp(join(root, 'work-'))
  const created = await call('/v1/sessions', { id: ID, model: 'codex/gpt-6.2-astra', cwd, interaction_policy: 'unattended-allow' })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
}, 60_000)

afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

/** Follows one turn's event stream to its end, as a client does; every event must be one a client accepts. */
async function turn(message: string): Promise<{ events: StreamEvent[]; status: string }> {
  const runId = `${ID}-${message}`
  const started = await call(`/v1/sessions/${ID}/turns`, { message, run_id: runId, execution_id: runId })
  expect(started.status, await started.clone().text()).toBe(202)
  const stream = await (await call(`/v1/runs/${runId}/events`)).text()
  const events = stream.split('\n').filter((line) => line.startsWith('data: {'))
    .map((line) => CanonicalStreamEventSchema.parse((JSON.parse(line.slice(6)) as { event: unknown }).event))
  const run = await (await call(`/v1/runs/${runId}`)).json() as { status: string }
  return { events, status: run.status }
}

const said = (events: StreamEvent[]): { id: string; text: string; delta: string }[] => events.flatMap((event) =>
  event.type === 'message.part.updated' && event.part.type === 'text' ? [{ id: event.part.id, text: event.part.text, delta: event.delta ?? '' }] : [])

it('keeps a run going through tool calls whose text or arguments do not fit an event', async () => {
  const { events, status } = await turn('tools')
  expect(status).toBe('done')
  const states = new Map(events.flatMap((event) => event.type === 'message.part.updated' && event.part.type === 'tool'
    ? [[event.part.callID, event.part.state as { status: string; input: Record<string, unknown>; output?: unknown; error?: string }] as const] : []))

  const failed = states.get('failed')!
  expect(failed.status).toBe('error')
  expect(failed.error!.length).toBeLessThanOrEqual(16_384)
  expect(failed.error).toMatch(/^pnpm test\nx+/u)
  expect(failed.error).toContain('100047 chars in all')
  expect(failed.error).toMatch(/the last line names the failing test$/u)
  // The error holds less than an output does, so the whole log is beside it.
  expect(failed.output).toHaveLength(100_047)
  expect(states.get('escaped')).toMatchObject({ status: 'error', error: expect.stringMatching(/tail$/u), output: expect.stringMatching(/tail$/u) })
  expect(states.get('listed')).toMatchObject({ status: 'completed', output: expect.stringMatching(/^y+\n\[… cut here: 1500018 chars in all …\]\ny+end of the listing$/u) })
  expect(states.get('written')).toMatchObject({ status: 'completed', output: 'ok', input: { path: 'report.md', content: expect.stringContaining('1500000 chars in all') } })
  // Only the error is too long here, so the call's arguments stay whole.
  expect(states.get('edited')).toMatchObject({ status: 'error', error: expect.stringMatching(/20008 chars in all[^]*no match$/u),
    input: { file_path: 'report.md', edits: Array.from({ length: 20 }, () => 'z'.repeat(5_000)) } })
  expect(states.get('inserted')).toMatchObject({ status: 'completed', output: 'ok', input: { truncated: true, preview: expect.stringMatching(/^\{"rows":\[0,1,2/u) } })
  expect(states.get('short')).toMatchObject({ status: 'error', error: 'exit 2' })
  expect(said(events).map(({ delta }) => delta).join('')).toBe('ANSWERED tools')
}, 60_000)

it('keeps a run going through an answer longer than an event, and the session after it', async () => {
  const { events, status } = await turn('essay')
  expect(status).toBe('done')
  const parts = said(events)
  const essay = ESSAY.map(([unit, count]) => unit.repeat(count)).join('') + 'ANSWERED essay'
  // The deltas carry every character. Compared by length first, so a failure does not print two megabytes.
  const deltas = parts.map(({ delta }) => delta).join('')
  expect(deltas.length).toBe(essay.length)
  expect(deltas === essay).toBe(true)
  // Each part's text is all it has gained, so the parts together are the whole answer too.
  const whole = new Map<string, string>()
  for (const { id, text, delta } of parts) {
    whole.set(id, (whole.get(id) ?? '') + delta)
    expect(text === whole.get(id)).toBe(true)
  }
  expect(whole.size).toBeGreaterThan(1)
  expect([...whole.values()].join('') === essay).toBe(true)

  const next = await turn('again')
  expect(next.status).toBe('done')
  expect(said(next.events).at(-1)!.text).toBe('ANSWERED again')
}, 60_000)

it('never numbers a preview of a structured result', () => {
  const event = { type: 'structured_output', data: { value: { rows: Array.from({ length: 2_000 }, (_, id) => ({ id })) } } }
  expect(fitCanonicalEvent({ type: 'raw', backend: 'claude', event })).toMatchObject({ type: 'warning', code: 'structured_output_too_large' })
})
