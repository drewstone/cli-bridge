/**
 * A retained native turn publishes each tool call as a `message.part.updated` part. A consumer (Braid) refuses any event
 * past agent-interface's contract (CONTRACT_MAX_JSON_BYTES serialized, CONTRACT_MAX_STRING_LENGTH per error string),
 * so a tool whose output is megabytes long used to end the run (ops-board #12254, four lane runs on 2026-12-23).
 */
import { CanonicalStreamEventSchema, CONTRACT_MAX_JSON_BYTES } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { toolPart } from '../src/sessions/retained/native-turn.js'

const event = (part: ReturnType<typeof toolPart>) => ({ type: 'message.part.updated', part })
const valid = (part: ReturnType<typeof toolPart>) => CanonicalStreamEventSchema.safeParse(event(part)).success
const bytes = (part: ReturnType<typeof toolPart>) => Buffer.byteLength(JSON.stringify(event(part)))
const stateOf = (part: ReturnType<typeof toolPart>): unknown => (part as unknown as { state: unknown }).state
const big = `${'x'.repeat(3 * 1024 * 1024)}THE-END`

describe('a successful tool with long output', () => {
  it("keeps a multi-megabyte result within the event's bound, with its tail", () => {
    const part = toolPart('s', 'r', 'call-1', 'exec_command', { cmd: 'cat big.log' }, 'completed', { result: big })
    expect(valid(part)).toBe(true)
    expect(bytes(part)).toBeLessThanOrEqual(CONTRACT_MAX_JSON_BYTES)
    const output = (stateOf(part) as { output: string }).output
    expect(output.endsWith('THE-END')).toBe(true)
    expect(output).toMatch(/chars, cut to the tail/)
  })

  it('keeps a result of escaped control characters within the bound', () => {
    const part = toolPart('s', 'r', 'call-2', 'exec_command', {}, 'completed', { result: '\u0001'.repeat(1024 * 1024) })
    expect(valid(part)).toBe(true)
  })

  it('keeps a large structured result within the bound, as its JSON text', () => {
    const part = toolPart('s', 'r', 'call-3', 'read', {}, 'completed', { result: { lines: Array(200_000).fill('row') } })
    expect(valid(part)).toBe(true)
  })

  it('leaves a short result as it was', () => {
    const part = toolPart('s', 'r', 'call-4', 'exec_command', {}, 'completed', { result: 'ok' })
    expect((stateOf(part) as { output: unknown }).output).toBe('ok')
  })
})

describe('a failed tool with long output', () => {
  it('publishes a contract-valid error part that keeps the failure tail', () => {
    const part = toolPart('s', 'r', 'call-5', 'exec_command', {}, 'error', { error: big, result: big })
    expect(valid(part)).toBe(true)
    expect(bytes(part)).toBeLessThanOrEqual(CONTRACT_MAX_JSON_BYTES)
    expect((stateOf(part) as { error: string }).error.endsWith('THE-END')).toBe(true)
  })

  it('leaves a short failure as it was', () => {
    const part = toolPart('s', 'r', 'call-6', 'exec_command', {}, 'error', { error: 'exit 2' })
    expect((stateOf(part) as { error: string }).error).toBe('exit 2')
  })
})
