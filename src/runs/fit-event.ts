/**
 * Fits an agent's own content to the canonical event contract, at the one place every event is numbered.
 *
 * A tool, a model or a runner decides how long its text is, and the contract refuses an event whose text is too long.
 * That refusal ended runs: on 2026-12-20 four Codex lanes on a failed command's 17,973 to 66,192 characters, on
 * 2026-12-23 four Kimi lanes on a completed tool's multi-megabyte result. Content that does not fit is cut, and says
 * how long it was. An event that is wrong for any other reason is still refused.
 */
import {
  CONTRACT_MAX_JSON_BYTES,
  CONTRACT_MAX_STRING_LENGTH,
  CanonicalStreamEventSchema,
  isBoundedEventContentJson,
  type StreamEvent,
} from '@tangle-network/agent-interface'

/** A tool's output, also when more would fit. A control character is six bytes once escaped, which still leaves room for the input and the error. */
const TOOL_OUTPUT_CHARS = CONTRACT_MAX_JSON_BYTES / 8

export function fitCanonicalEvent(input: StreamEvent): StreamEvent {
  const event = withFittedOutput(input)
  const parsed = CanonicalStreamEventSchema.safeParse(event)
  if (parsed.success) return parsed.data
  const fitted = withFittedContent(JSON.parse(JSON.stringify(event)) as StreamEvent)
  for (const issue of CanonicalStreamEventSchema.safeParse(fitted).error?.issues ?? []) {
    // The contract's shorter limits are on identifiers, and a cut identifier names something else.
    if (issue.code === 'too_big' && issue.origin === 'string' && issue.maximum === CONTRACT_MAX_STRING_LENGTH)
      cutAt(fitted, issue.path)
  }
  return CanonicalStreamEventSchema.parse(fitted)
}

/** Keeps the start, which names what ran, and more of the end, where a failure is reported. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const marker = `\n[… cut here: ${text.length} chars in all …]\n`
  const start = Math.floor((max - marker.length) / 4)
  // Neither side may keep half of a surrogate pair.
  return text.slice(0, start).replace(/[\uD800-\uDBFF]$/u, '') + marker
    + text.slice(text.length - (max - marker.length - start)).replace(/^[\uDC00-\uDFFF]/u, '')
}

function withFittedOutput(event: StreamEvent): StreamEvent {
  if (event.type !== 'message.part.updated' || event.part.type !== 'tool') return event
  const { state } = event.part
  if (state.status === 'pending' || state.status === 'running') return event
  // A failed command's whole output can arrive as its error alone, which holds less than an output does.
  const output = state.output ?? (state.status !== 'completed' && (state.error?.length ?? 0) > CONTRACT_MAX_STRING_LENGTH ? state.error : state.output)
  const text = typeof output === 'string' ? output : JSON.stringify(output) ?? ''
  if (output === state.output && text.length <= TOOL_OUTPUT_CHARS) return event
  return { ...event, part: { ...event.part, state: { ...state, output: cut(text, TOOL_OUTPUT_CHARS) } } }
}

function withFittedContent(event: StreamEvent): StreamEvent {
  if (event.type === 'raw')
    return isBoundedEventContentJson(event.event) ? event : { ...event, event: preview(event.event, TOOL_OUTPUT_CHARS) }
  if (event.type === 'child-task')
    return event.raw === undefined ? event : { ...event, raw: fittedRecord(event.raw) }
  if (event.type !== 'message.part.updated') return event
  const { part } = event
  if (part.type === 'tool')
    return { ...event, part: { ...part, state: { ...part.state, input: fittedRecord(part.state.input) } } }
  if (part.type !== 'text' && part.type !== 'reasoning') return event
  // The part's text so far only grows, and what a reader has must stay its start: keep the start, the same at every event.
  return {
    ...event,
    part: { ...part, text: startWithin(part.text, CONTRACT_MAX_JSON_BYTES * 3 / 4) },
    ...(event.delta === undefined ? {} : { delta: cut(event.delta, CONTRACT_MAX_JSON_BYTES / 32) }),
  }
}

/** A tool's arguments as they are when short, else with each long text cut, else as a preview of their JSON. */
function fittedRecord(record: Record<string, unknown>): Record<string, unknown> {
  const short = Object.fromEntries(Object.entries(record)
    .map(([key, value]) => [key, typeof value === 'string' ? cut(value, CONTRACT_MAX_STRING_LENGTH / 4) : value]))
  return JSON.stringify(short).length <= CONTRACT_MAX_STRING_LENGTH && isBoundedEventContentJson(short)
    ? short : preview(record, CONTRACT_MAX_STRING_LENGTH)
}

function preview(value: unknown, max: number): Record<string, unknown> {
  return { truncated: true, preview: cut(JSON.stringify(value), max) }
}

function startWithin(text: string, bytes: number): string {
  const size = (value: string): number => Buffer.byteLength(JSON.stringify(value))
  if (size(text) <= bytes) return text
  let chars = bytes
  while (size(text.slice(0, chars)) > bytes) chars /= 2
  return `${text.slice(0, chars).replace(/[\uD800-\uDBFF]$/u, '')}\n[… the rest of this part is in its deltas …]`
}

function cutAt(event: StreamEvent, path: readonly PropertyKey[]): void {
  let owner = event as unknown as Record<PropertyKey, unknown>
  for (const key of path.slice(0, -1)) owner = owner[key] as Record<PropertyKey, unknown>
  const key = path.at(-1)!
  owner[key] = cut(owner[key] as string, CONTRACT_MAX_STRING_LENGTH)
}
