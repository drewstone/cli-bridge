/**
 * Fits an agent's own content to the canonical event contract: a text where it is read (`growPart`), and anything else at
 * the one place every event is numbered (`fitCanonicalEvent`).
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
/** Serialized bytes of a part's text so far and of the text it gains, which share one event. */
const PART_TEXT_BYTES = CONTRACT_MAX_JSON_BYTES * 3 / 4
const PART_DELTA_BYTES = CONTRACT_MAX_JSON_BYTES * 3 / 16

export function fitCanonicalEvent(input: StreamEvent): StreamEvent {
  let event = withFittedOutput(input)
  // Each step runs only when the event still does not fit, so a long error costs no tool its arguments.
  for (const fit of [withFittedStrings, withFittedContent, withFittedStrings]) {
    const parsed = CanonicalStreamEventSchema.safeParse(event)
    if (parsed.success) return parsed.data
    event = fit(event, parsed.error.issues)
  }
  return CanonicalStreamEventSchema.parse(event)
}

/** The failure code of a turn whose structured result no event can hold. */
export const STRUCTURED_OUTPUT_TOO_LARGE = 'structured_output_too_large'

/**
 * A whole value as the field an event carries it in: `key` itself, or `<key>_json` with its JSON text when `fits` refuses
 * the value for its lists, fields, depth or texts. Undefined when neither fits, so a value never goes out with a piece missing.
 */
export function wholeValue(
  key: string,
  value: unknown,
  fits: (field: Record<string, unknown>) => boolean = (field) => isBoundedEventContentJson(field),
): Record<string, unknown> | undefined {
  const plain = { [key]: value }
  if (fits(plain)) return plain
  const text = { [`${key}_json`]: JSON.stringify(value) }
  return fits(text) ? text : undefined
}

/** A text or reasoning part being written: all its text so far, which every event of the part repeats. */
export interface OpenPart { index: number; text: string }

/** Adds text to the open part, in deltas that each fit an event beside that part, and opens the next part when it is full. */
export function* growPart(open: OpenPart, gained: string, nextIndex: () => number): Generator<OpenPart & { delta: string }> {
  for (let rest = gained; rest;) {
    const delta = startWithin(rest, PART_DELTA_BYTES)
    rest = rest.slice(delta.length)
    const text = open.text + delta
    if (startWithin(text, PART_TEXT_BYTES) === text) open.text = text
    else [open.index, open.text] = [nextIndex(), delta]
    yield { ...open, delta }
  }
}

/** A turn's whole answer as one text the contract accepts. */
export function fittedAnswer(text: string): string {
  const kept = startWithin(text, CONTRACT_MAX_JSON_BYTES - 1_024)
  return kept === text ? text : `${kept}\n[… cut here: ${text.length} chars in all …]`
}

type Issues = NonNullable<ReturnType<typeof CanonicalStreamEventSchema.safeParse>['error']>['issues']

function withFittedStrings(event: StreamEvent, issues: Issues): StreamEvent {
  const fitted = JSON.parse(JSON.stringify(event)) as StreamEvent
  for (const issue of issues) {
    // The contract's shorter limits are on identifiers, and a cut identifier names something else.
    if (issue.code === 'too_big' && issue.origin === 'string' && issue.maximum === CONTRACT_MAX_STRING_LENGTH)
      cutAt(fitted, issue.path)
  }
  return fitted
}

/** Keeps the start, which names what ran, and more of the end, where a failure is reported. */
export function cut(text: string, max: number): string {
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
  if (event.type === 'raw') {
    if (isBoundedEventContentJson(event.event)) return event
    // A preview of a structured result would read as the result. The turn sends one whole (`wholeValue`) or fails.
    if ((event.event as { type?: unknown } | null)?.type === 'structured_output')
      return { type: 'warning', code: STRUCTURED_OUTPUT_TOO_LARGE, message: 'A structured result that does not fit in one event was left out.' }
    return { ...event, event: preview(event.event, TOOL_OUTPUT_CHARS) }
  }
  if (event.type === 'child-task')
    return event.raw === undefined ? event : { ...event, raw: fittedRecord(event.raw) }
  if (event.type !== 'message.part.updated' || event.part.type !== 'tool') return event
  const { part } = event
  return { ...event, part: { ...part, state: { ...part.state, input: fittedRecord(part.state.input) } } }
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

/** The longest start of a text whose JSON takes at most `bytes`. */
function startWithin(text: string, bytes: number): string {
  const fits = (value: string): boolean => Buffer.byteLength(JSON.stringify(value)) <= bytes
  // Six bytes is the most one UTF-16 unit takes once escaped.
  if (text.length * 6 + 2 <= bytes || fits(text)) return text
  let [kept, tooLong] = [0, bytes]
  while (tooLong - kept > 1) {
    const middle = Math.floor((kept + tooLong) / 2)
    if (fits(text.slice(0, middle))) kept = middle
    else tooLong = middle
  }
  return text.slice(0, kept).replace(/[\uD800-\uDBFF]$/u, '')
}

function cutAt(event: StreamEvent, path: readonly PropertyKey[]): void {
  let owner = event as unknown as Record<PropertyKey, unknown>
  for (const key of path.slice(0, -1)) owner = owner[key] as Record<PropertyKey, unknown>
  const key = path.at(-1)!
  owner[key] = cut(owner[key] as string, CONTRACT_MAX_STRING_LENGTH)
}
