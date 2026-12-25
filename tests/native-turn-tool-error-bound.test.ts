/**
 * A failed tool's text reaches the canonical stream within the envelope contract. On 2026-12-20 four boxed codex lanes
 * (fleet braid, op-ph0ny) ended mid-work when a command exited non-zero with 17,973 to 66,192 characters of output: the
 * whole output became `part.state.error`, CanonicalStreamEventSchema refused it (`too_big`, maximum 16,384), and the run
 * failed with RUNTIME_FINAL_ERROR. No provider is spawned: the native session replays the codex wire frames.
 */
import { CanonicalStreamEventSchema, type StreamEvent } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { LIVE_TURN_SETTLED, LIVE_WIRE_EVENT, LiveNativeSession } from '../src/backends/live-session-native.js'
import type { Run } from '../src/runs/registry.js'
import { canonicalTurn, type NativeTurnInput } from '../src/sessions/retained/native-turn.js'

function nativeReplaying(frames: Record<string, unknown>[]): LiveNativeSession {
  return Object.create(LiveNativeSession.prototype, {
    launch: { value: { kind: 'codex-app-server' } },
    captureTurn: { value: undefined },
    madeByChild: { value: () => false },
    turn: { value: async function* () { yield* frames } },
  }) as LiveNativeSession
}

async function turnEvents(frames: Record<string, unknown>[]): Promise<StreamEvent[]> {
  const input = {
    native: nativeReplaying(frames),
    run: { id: 'run-tool-error-bound', signal: new AbortController().signal } as unknown as Run,
    sessionId: 'session-tool-error-bound',
    prompt: 'run the gate',
    backendName: 'codex',
    providerName: 'codex',
    environmentId: 'environment-tool-error-bound',
    content: { next: 0 },
    interactions: {} as NativeTurnInput['interactions'],
    interactionPolicy: 'unattended-allow',
    answerInteraction: async () => {},
  } satisfies NativeTurnInput
  const events: StreamEvent[] = []
  for await (const { event } of canonicalTurn(input)) events.push(event)
  return events
}

describe('a failed tool with long output', () => {
  it('publishes a contract-valid error part that keeps the output and the failure tail', async () => {
    const output = 'FAIL '.repeat(13_000) + 'the last line names the failing test'
    const events = await turnEvents([
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-1', name: 'exec_command', phase: 'start', input: { cmd: 'pnpm test' } } },
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-1', phase: 'result', isError: true, output } },
      { type: LIVE_TURN_SETTLED },
    ])
    for (const event of events) CanonicalStreamEventSchema.parse(event)
    const failed = events.flatMap((event) => event.type === 'message.part.updated' && event.part.type === 'tool'
      && event.part.state.status === 'error' ? [event.part.state] : [])
    expect(failed).toHaveLength(1)
    const [state] = failed
    if (state?.status !== 'error') throw new Error('no error part')
    expect(state.error!.length).toBeLessThanOrEqual(16_384)
    expect(state.error).toMatch(/the last line names the failing test$/)
    expect(state.error).toContain(`${output.length} chars`)
    expect(state.output).toBe(output)
  })

  it("keeps a multi-megabyte failure within the event's serialized bound", async () => {
    const output = '\u0001'.repeat(2_000_000) + 'tail'
    const events = await turnEvents([
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-3', name: 'exec_command', phase: 'result', isError: true, output } },
      { type: LIVE_TURN_SETTLED },
    ])
    for (const event of events) CanonicalStreamEventSchema.parse(event)
    const part = events.find((event) => event.type === 'message.part.updated')
    const state = part?.type === 'message.part.updated' && part.part.type === 'tool' ? part.part.state : null
    expect(state?.status === 'error' && typeof state.output === 'string' && state.output.endsWith('tail')).toBe(true)
  })

  it('leaves a short failure as it was', async () => {
    const events = await turnEvents([
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-2', name: 'exec_command', phase: 'result', isError: true, output: 'exit 2' } },
      { type: LIVE_TURN_SETTLED },
    ])
    const part = events.find((event) => event.type === 'message.part.updated')
    expect(part?.type === 'message.part.updated' && part.part.type === 'tool' ? part.part.state : null)
      .toMatchObject({ status: 'error', error: 'exit 2' })
  })
})

/**
 * The same bound for a tool that succeeds. On 2026-12-23 four Braid kimi lanes ended with RUNTIME_FINAL_ERROR on
 * `part.state.output: event content exceeds its serialized byte bound` (ops-board #12254): a completed tool's whole
 * result became `part.state.output`, past CONTRACT_MAX_JSON_BYTES.
 */
describe('a successful tool with long output', () => {
  it("keeps a multi-megabyte result within the event's serialized bound, with its tail", async () => {
    const output = 'x'.repeat(3_000_000) + 'the last line of the listing'
    const events = await turnEvents([
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-4', name: 'exec_command', phase: 'start', input: { cmd: 'cat big.log' } } },
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-4', phase: 'result', isError: false, output } },
      { type: LIVE_TURN_SETTLED },
    ])
    for (const event of events) CanonicalStreamEventSchema.parse(event)
    const done = events.flatMap((event) => event.type === 'message.part.updated' && event.part.type === 'tool'
      && event.part.state.status === 'completed' ? [event.part.state] : [])
    expect(done).toHaveLength(1)
    const output0 = done[0]?.status === 'completed' ? done[0].output : undefined
    expect(typeof output0 === 'string' && output0.endsWith('the last line of the listing')).toBe(true)
    expect(output0).toContain(`${output.length} chars`)
  })

  it('keeps a result of escaped control characters within the bound', async () => {
    const events = await turnEvents([
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-5', name: 'exec_command', phase: 'result', isError: false, output: '\u0001'.repeat(2_000_000) } },
      { type: LIVE_TURN_SETTLED },
    ])
    for (const event of events) CanonicalStreamEventSchema.parse(event)
  })

  it('leaves a short result as it was', async () => {
    const events = await turnEvents([
      { type: LIVE_WIRE_EVENT, event: { kind: 'tool', id: 'call-6', name: 'exec_command', phase: 'result', isError: false, output: 'ok' } },
      { type: LIVE_TURN_SETTLED },
    ])
    const part = events.find((event) => event.type === 'message.part.updated')
    expect(part?.type === 'message.part.updated' && part.part.type === 'tool' ? part.part.state : null)
      .toMatchObject({ status: 'completed', output: 'ok' })
  })
})
