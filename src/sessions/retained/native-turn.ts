/**
 * Translation of one native provider turn into canonical runtime events.
 *
 * Anything the translator does not recognise is forwarded as a `raw` event
 * rather than dropped, so a provider that grows a new event shape degrades to
 * an opaque record instead of a silent gap in the transcript.
 */

import {
  agentStructuredOutputResultSchema,
  CONTRACT_MAX_JSON_BYTES,
  DurablePlanSchema,
  InteractionRequestSchema,
  canonicalCandidateDigest,
  interactionRequestDigest,
  isBoundedEventContentJson,
  permissionAnswerSpec,
  type AgentEnvironmentEvent,
  type DurablePlan,
  type InteractionRequest,
  type InteractionRequestMaterial,
  type InteractionResponse,
  type Part,
  type RequestedInteractions,
  type StreamEvent,
  type ToolState,
} from '@tangle-network/agent-interface'
import type { NativeSession, NativeTurnOptions } from '../../backends/types.js'
import {
  piResponseIdentityDelta,
  piResponseIdentityFromEvent,
  type PiResponseIdentity,
  type PiUsageReceipt,
} from '../../backends/pi.js'
import type { ChildTaskUpdate } from '../../backends/claude-child-tasks.js'
import { growPart, STRUCTURED_OUTPUT_TOO_LARGE, wholeValue, type OpenPart } from '../../runs/fit-event.js'
import type { Run } from '../../runs/registry.js'
import { claudeAnsweringModel, sanitizeUpstreamErrorDetail } from '../../backends/claude.js'
import { PLAN_FEEDBACK_FIELD } from '../../backends/claude-interactions.js'
import { LIVE_CHILD_TASK, LIVE_SERVED_MODEL, LIVE_TURN_SETTLED, LIVE_WIRE_EVENT, LiveNativeSession } from '../../backends/live-session-native.js'
import { OPENCLAW_REPLY, OPENCLAW_TURN_SETTLED, OpenclawNativeSession } from '../../backends/openclaw-native-session.js'
import { longRetryWait, OUTPUT_CAP_FAILURE, opencodeOutputCapError, opencodeOutputCapMessage, opencodeShellOutcome,
  opencodeStepUsage } from '../../backends/opencode.js'
import { numberValue, recordValue, stringValue } from './json-values.js'

export interface NativeTurnInput {
  native: NativeSession
  run: Run
  sessionId: string
  prompt: string
  toolChoice?: 'none'
  /** Image input and plan mode for this turn, already checked against the backend. */
  turnOptions?: NativeTurnOptions
  backendName: string
  providerName: string
  environmentId: string
  /** The turn's next content part. A runner started again inside the turn counts on, so it replaces no earlier part. */
  content: { next: number }
  interactions: RequestedInteractions
  /**
   * Who answers permission prompts. `unattended-allow` and `unattended-deny` make the Bridge
   * answer each one itself, so an unattended run gets what a one-shot turn already has.
   */
  interactionPolicy: 'interactive' | 'unattended-deny' | 'unattended-allow'
  /** Answer provider UI for the Bridge: what the turn did not admit is denied. */
  answerInteraction: (input: {
    run: Run
    request: InteractionRequest
    nativeId: string
  }, decision: 'allow' | 'deny') => Promise<void>
}

type DeferAnswer = (answer: Promise<void>) => void

/**
 * The one turn driver: it owns the loop, the raw fallback, deferred answers
 * and the failing catch. opencode's step is `opencodeStep`, OpenClaw's `openclawStep`, and every other shared wire
 * client's (live-session-native.ts) is `liveStep`.
 */
export async function* canonicalTurn(input: NativeTurnInput): AsyncIterable<{ event: StreamEvent }> {
  const { native, run, prompt, backendName } = input
  yield { event: { type: 'status', status: 'started' } }
  // The runner's own name for this session, by which a person or another client can resume it.
  const nativeSessionId = native instanceof LiveNativeSession ? native.providerSessionId() : null
  if (nativeSessionId) yield { event: { type: 'session.updated', sessionId: boundedRuntimeId(nativeSessionId), time: { updated: Date.now() } } }
  const answers: Promise<void>[] = []
  const deferAnswer: DeferAnswer = answer => {
    // A response can fail while the stream is paused at a yield. Observe it now,
    // then join the original promise at settlement so its failure still wins over an abort.
    void answer.catch(() => {})
    answers.push(answer)
  }
  const step = native instanceof OpenclawNativeSession ? openclawStep(input)
    : native instanceof LiveNativeSession ? native.wire === 'opencode-http' ? opencodeStep(input, native, deferAnswer)
      : liveStep(input, native, deferAnswer) : null
  try {
    for await (const raw of native.turn(prompt, run.signal, input.toolChoice, input.turnOptions)) {
      const event = recordValue(raw)
      if (!event) {
        yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      for (const translated of step?.(event) ?? [{ type: 'raw', backend: backendName, event: raw } satisfies StreamEvent]) yield { event: translated }
    }
    await Promise.all(answers)
  } catch (thrown) {
    // An answer the Bridge could not deliver aborts the native turn; report that cause, not the abort.
    const answerFailure = (await Promise.allSettled(answers))
      .find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')?.reason
    const error = answerFailure ?? thrown
    if (!run.signal.aborted)
      yield {
        event: { type: 'status', status: 'failed', detail: error instanceof Error ? error.message : String(error) },
      }
    throw error
  } finally {
    if (native.captureTurn) run.setNativeCapture(await native.captureTurn(run.snapshot()))
  }
}

/**
 * Publish a provider dialog this turn requested, deny one it did not, or answer a permission
 * prompt as the turn's unattended policy says. A native request can be answered as soon as it is published.
 */
function admitInteraction(
  input: NativeTurnInput,
  interaction: { request: InteractionRequest; nativeId: string },
  deferAnswer: DeferAnswer,
): StreamEvent {
  // Nobody answers an unattended run: the Bridge grants or refuses a permission and a plan by policy, and a
  // question, which has no safe default answer, is declined so the runner goes on with its own judgment.
  const kind = interaction.request.kind
  const byPolicy = input.interactionPolicy !== 'interactive'
  const requested = (input.interactions as Readonly<Record<string, boolean | undefined>>)[kind] === true
  if (byPolicy || !requested) {
    const decision = byPolicy && input.interactionPolicy === 'unattended-allow' && kind !== 'question' ? 'allow' : 'deny'
    deferAnswer(new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        void input.answerInteraction({
          run: input.run,
          request: interaction.request,
          nativeId: interaction.nativeId,
        }, decision).then(resolve, reject)
      })
    }).catch(async (error: unknown) => {
      // The harness waits on this answer forever; end the turn instead of leaving it waiting.
      await input.native.abort().catch(() => {})
      throw new Error(`the Bridge could not ${decision} the ${interaction.request.kind} interaction: ${error instanceof Error ? error.message : String(error)}`)
    }))
    return byPolicy
      ? {
          type: 'warning',
          code: 'interaction_answered_by_policy',
          message: `${kind} interaction was answered ${decision} by interaction_policy ${input.interactionPolicy}`,
        }
      : {
          type: 'warning',
          code: 'interaction_not_requested',
          message: `${interaction.request.kind} interaction was denied because this turn did not request it`,
        }
  }
  input.run.registerInteraction({ request: interaction.request, nativeId: interaction.nativeId })
  return { type: 'interaction', request: interaction.request }
}

function settledStatus(failure: string | null): StreamEvent {
  return { type: 'status', status: failure ? 'failed' : 'completed', ...(failure ? { detail: failure } : {}) }
}

/**
 * How a turn that owes a structured result ends. The result is whole: as its receipt, or, when the receipt's limits on
 * lists, fields, depth or texts refuse it, with its JSON text as `value_json` in place of `value`. One that no event can
 * hold is sent as the answer's text and the turn fails: a caller that asked for a result never reads `completed` without one.
 */
function structuredEnd(input: NativeTurnInput, schemaDigest: string, value: unknown, missing: string): StreamEvent[] {
  if (!recordValue(value)) return [settledStatus(missing)]
  const carried = (field: Record<string, unknown>) => ({ type: 'raw' as const, backend: input.backendName,
    event: { type: 'structured_output', data: { schemaDigest, ...field } } })
  // The contract's reader bounds the value or its text alone; the event around it has to fit as well.
  const field = wholeValue('value', value, (candidate) => agentStructuredOutputResultSchema.safeParse({ schemaDigest, ...candidate }).success
    && isBoundedEventContentJson(carried(candidate)))
  if (field) return [carried(field), settledStatus(null)]
  const answer = JSON.stringify(value)
  const size = Buffer.byteLength(JSON.stringify(carried({ value_json: answer })))
  return [...textEvents('text', input, { index: input.content.next++, text: '' }, answer),
    settledStatus(`${STRUCTURED_OUTPUT_TOO_LARGE}: the structured answer takes ${size.toLocaleString('en-US')} bytes in an event, `
      + `and one event holds at most ${CONTRACT_MAX_JSON_BYTES.toLocaleString('en-US')}; the whole answer is in this turn's text`)]
}

/**
 * OpenClaw's step: each answered `openclaw agent` call of the turn (the prompt, and any `/steer`) is
 * one text part with that call's usage; the settle frame ends the turn with the first failure.
 */
function openclawStep(input: NativeTurnInput): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { backendName } = input
  return (event) => {
    const type = String(event.type ?? '')
    if (type === OPENCLAW_TURN_SETTLED) {
      return [settledStatus(typeof event.error === 'string' ? sanitizeUpstreamErrorDetail(event.error) : null)]
    }
    if (type !== OPENCLAW_REPLY) return null
    const text = typeof event.text === 'string' ? event.text : ''
    const usage = recordValue(event.usage)
    return [
      ...(text ? textEvents('text', input, { index: input.content.next++, text: '' }, text) : []),
      ...(usage ? [{ type: 'raw', backend: backendName, event: usageEnvironmentEvent({ input: numberValue(usage.input_tokens) ?? undefined,
        freshInput: numberValue(usage.fresh_input_tokens) ?? undefined, cacheRead: numberValue(usage.cache_read_input_tokens) ?? undefined,
        cacheWrite: numberValue(usage.cache_write_input_tokens) ?? undefined, output: numberValue(usage.output_tokens) ?? undefined }, undefined) } satisfies StreamEvent] : []),
    ]
  }
}

/**
 * Names each model that answered in the turn once, as the response identity the run's result collects (`provider_models`).
 * Only what the runner says answered: a model that was asked for or configured is never one.
 */
function servedModels(backend: string): (model: string | null | undefined) => StreamEvent[] {
  const named = new Set<string>()
  return (model) => {
    if (!model || named.has(model)) return []
    named.add(model)
    return [{ type: 'raw', backend, event: { type: 'raw', data: { model, provider_models: [model] } } }]
  }
}

/**
 * A live session's step (live-session-native.ts): one shared-driver `WireEvent` to canonical events, or null to
 * keep the frame as `raw`. A run of text or of reasoning is one content part fed by its deltas, and a new part
 * starts when an event cannot hold it, or the other kind, a tool call or an interaction comes between; a tool call is
 * one tool part. The settle frame carries the turn's usage. A subagent's update is a `child-task` event; its own tool
 * calls and a steer's receipt stay raw.
 */
function liveStep(
  input: NativeTurnInput,
  native: LiveNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId } = input
  const tools = new Map<string, { name: string; args: Record<string, unknown> }>()
  const served = servedModels(input.backendName)
  let open: OpenPart & { kind: 'text' | 'reasoning' } | null = null
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: input.backendName, event })
  return (frame) => {
    const type = String(frame.type ?? '')
    if (type === LIVE_TURN_SETTLED) {
      const failure = typeof frame.error === 'string' ? sanitizeUpstreamErrorDetail(frame.error)
        : frame.stopReason === 'refusal' ? 'the agent refused the prompt' : null
      const usage = recordValue(frame.usage)
      const read = (key: string) => numberValue(usage?.[key]) ?? undefined
      const counted = usage && [read('input'), read('output')].some((count) => count !== undefined && count > 0)
      const out: StreamEvent[] = counted ? [raw(usageEnvironmentEvent({ input: read('input'), output: read('output'), reasoning: read('reasoning'),
        cacheRead: read('cacheRead'), cacheWrite: read('cacheWrite') }, undefined))] : []
      // A session launched with an output schema owes a structured value at every successful turn's end.
      return [...out, ...(native.outputSchemaDigest !== undefined && failure === null
        ? structuredEnd(input, native.outputSchemaDigest, frame.structured, `${input.backendName} completed without the required native structured output`)
        : [settledStatus(failure)])]
    }
    if (type === LIVE_CHILD_TASK) {
      const { childId, parentChildId, sourceEventId, ...update } = frame.task as ChildTaskUpdate
      return [{ ...update, childId: boundedRuntimeId(childId), ...(parentChildId ? { parentChildId: boundedRuntimeId(parentChildId) } : {}),
        runner: input.backendName, sourceEventId: boundedRuntimeId(sourceEventId) }]
    }
    if (type === LIVE_SERVED_MODEL) return served(stringValue(frame.model))
    if (type !== LIVE_WIRE_EVENT) return null
    const event = recordValue(frame.event) ?? {}
    const kind = String(event.kind ?? '')
    if (kind === 'text' || kind === 'reasoning') {
      const delta = stringValue(event.delta)
      if (!delta) return []
      if (open?.kind !== kind) open = { kind, index: input.content.next++, text: '' }
      return textEvents(kind, input, open, delta)
    }
    if (kind === 'tool') {
      const id = stringValue(event.id)
      if (!id || native.madeByChild(id)) return null
      open = null
      const known = tools.get(id) ?? { name: stringValue(event.name) ?? 'tool', args: {} }
      const args = recordValue(event.input) ?? known.args
      tools.set(id, { name: known.name, args })
      const output = typeof event.output === 'string' ? event.output : event.output === undefined ? undefined : JSON.stringify(event.output)
      const status = event.phase === 'result' ? (event.isError === true ? 'error' : 'completed') : event.phase === 'update' ? 'running' : 'pending'
      return [{ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, known.name, args, status,
        status === 'completed' ? { output: output ?? null } : status === 'error' ? { error: output || 'tool failed' } : undefined) }]
    }
    if (kind === 'interaction') {
      const nativeId = stringValue(event.id)
      if (!nativeId) return []
      // What the agent says after the answer is a new part, not the end of the sentence before it.
      open = null
      const payload = recordValue(event.payload) ?? {}
      const form = interactionForm(payload, event.ask)
      if (form) {
        const interaction = boundInteraction(run, nativeId, form, sessionId, input.providerName, input.environmentId)
        if (interaction) {
          const admitted = admitInteraction(input, interaction, deferAnswer)
          const plan = form.kind !== 'plan' ? null : durablePlanFromNative(recordValue(payload.plan) ?? {
            id: boundedRuntimeId(`${run.id}:plan:${nativeId}`), revision: 1, body: form.body, submittedAt: new Date().toISOString() })
          return plan ? [{ type: 'plan.submitted', plan }, admitted] : [admitted]
        }
      }
      // An ACP request names its tool call; a stream wire's (Claude's) names the tool and its input.
      const call = recordValue(payload.toolCall) ?? { title: payload.toolName, rawInput: payload.input }
      if (!form && event.ask !== 'question') {
        const title = (stringValue(call.title) ?? 'tool').replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').trim().slice(0, 120) || 'tool'
        const body = call.rawInput === undefined ? null : JSON.stringify(call.rawInput).slice(0, 4_000)
        const interaction = permissionInteraction(run, nativeId, `Permission: ${title}`, body, sessionId, input.providerName, input.environmentId)
        if (interaction) return [admitInteraction(input, interaction, deferAnswer)]
      }
      // The agent waits on every interaction; one the Bridge cannot publish is cancelled.
      deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: `the agent asked a ${String(event.ask)} cli-bridge cannot publish; it was cancelled` }]
    }
    if (kind === 'usage') {
      const record = recordValue(event.record) ?? {}
      // A subagent's calls are its task's, whatever model it ran on.
      return native.wire === 'pi-rpc' ? served(piResponseIdentityFromEvent(record)?.model)
        : record.parent_tool_use_id ? [] : served(claudeAnsweringModel(record))
    }
    // Todos, commands, compaction and background notices are not a turn's output.
    return []
  }
}

/**
 * A wire's interaction as a canonical form, where the wire sent one: `{ kind, title, body?, answerSpec? }`, as the
 * shared drivers build for a permission, a question and a plan. A permission without an answer spec takes the
 * Bridge's allow-once or deny; a question or plan must name its own. An ACP request (`toolCall`) has no form.
 */
function interactionForm(payload: Record<string, unknown>, ask: unknown): InteractionForm | null {
  const kind = payload.kind
  const title = stringValue(payload.title)
  if ((kind !== 'permission' && kind !== 'question' && kind !== 'plan') || kind !== ask || !title) return null
  const body = stringValue(payload.body) ?? (payload.subject === undefined ? null : JSON.stringify(payload.subject).slice(0, 4_000))
  const spec = recordValue(payload.answerSpec)
  if (!spec && kind !== 'permission') return null
  return {
    kind,
    title: title.slice(0, 200),
    ...(body ? { body } : {}),
    answerSpec: (spec as InteractionForm['answerSpec'] | null) ?? permissionAnswerSpec({ allowFeedback: false }),
  }
}

/**
 * opencode's step: one frame of its live session (live-session-native.ts, on the shared `opencode-http` driver) to
 * canonical events, or null to keep it as `raw`. Text, reasoning and interactions read as every live session's do
 * (`liveStep`); a tool call is running from its start and ends with its shell outcome; each step receipt is one
 * model call's usage, with the model that answered it. The first failure sticks, as in one-shot; an abort is the
 * run's own. A provider retry wait past the Bridge's limit fails the turn as `opencode run` does, instead of leaving
 * it asleep until a caller's timeout.
 */
function opencodeStep(
  input: NativeTurnInput,
  native: LiveNativeSession & { readonly outputTokenCap?: number },
  deferAnswer: DeferAnswer,
): (frame: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const live = liveStep(input, native, deferAnswer)
  const tools = new Map<string, { name: string; args: Record<string, unknown>; status: string }>()
  const served = servedModels(backendName)
  let processing = false
  let failure: string | null = null
  /** The current model call wrote answer text or called a tool. */
  let wrote = false
  /** The turn's last step receipt so far: why it ended, what it spent, and whether that call wrote anything. */
  let lastStep: { reason: unknown; tokens: unknown; wrote: boolean } | undefined
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const fail = (error: Record<string, unknown> | null): void => {
    if (!error || error.name === 'MessageAbortedError') return
    const message = stringValue(recordValue(error.data)?.message) ?? stringValue(error.name) ?? undefined
    // A canonical status carries no failure type, so an output-cap failure names its type at the start of its detail.
    const capped = message === undefined ? undefined : opencodeOutputCapError(message, error)
    failure ??= capped === undefined ? sanitizeUpstreamErrorDetail(message) : `${OUTPUT_CAP_FAILURE}: ${sanitizeUpstreamErrorDetail(capped)}`
  }
  return (frame) => {
    const type = String(frame.type ?? '')
    if (type === LIVE_TURN_SETTLED) {
      if (typeof frame.error === 'string')
        fail(recordValue(recordValue(frame.native)?.error) ?? { name: 'Error', data: { message: frame.error } })
      // A turn whose last model call stopped at the output cap before it wrote anything has no answer to complete,
      // whatever its earlier calls did.
      if (!failure && lastStep?.reason === 'length' && !lastStep.wrote)
        failure = `${OUTPUT_CAP_FAILURE}: ${opencodeOutputCapMessage(native.outputTokenCap, lastStep.tokens)}`
      if (!native.outputSchemaDigest || failure) return [settledStatus(failure)]
      return structuredEnd(input, native.outputSchemaDigest, frame.structured, 'OpenCode completed without the required native structured output')
    }
    if (type !== LIVE_WIRE_EVENT) return null
    const event = recordValue(frame.event) ?? {}
    const kind = String(event.kind ?? '')
    const out: StreamEvent[] = []
    if (!processing && (kind === 'text' || kind === 'reasoning' || kind === 'tool' || kind === 'usage')) {
      processing = true
      out.push({ type: 'status', status: 'processing' })
    }
    if (kind === 'text') {
      if (stringValue(event.delta)) wrote = true
      return [...out, ...(live(frame) ?? [])]
    }
    if (kind === 'tool') {
      const id = stringValue(event.id)
      if (!id) return null
      const known = tools.get(id)
      // A call's start arrives during the model call that made it; its result may arrive after that call ended.
      if (!known) wrote = true
      const name = known?.name ?? stringValue(event.name) ?? 'tool'
      const args = recordValue(event.input) ?? known?.args ?? {}
      const exitCode = event.exitCode === null ? null : numberValue(event.exitCode) ?? undefined
      const ended = event.phase === 'result'
      const shell = ended ? opencodeShellOutcome(name, { status: event.isError === true ? 'error' : 'completed',
        ...(exitCode === undefined ? {} : { metadata: { exit: exitCode } }) }) : undefined
      const status = !ended ? 'running' : shell?.error || event.isError === true ? 'error' : 'completed'
      if (known?.status === status) return out
      tools.set(id, { name, args, status })
      const output = typeof event.output === 'string' ? event.output : event.output === undefined ? undefined : JSON.stringify(event.output)
      const outcome = status === 'completed' ? { output: output ?? null }
        : shell?.error ? { error: event.isError === true ? output || shell.error : shell.error, result: output }
        : status === 'error' ? { error: output || 'tool failed' } : undefined
      return [...out, { type: 'message.part.updated', part: toolPart(sessionId, run.id, id, name, args, status, outcome, shell?.exitCode) }]
    }
    if (kind === 'usage') {
      const part = recordValue(recordValue(event.record)?.part)
      if (!part) return out
      lastStep = { reason: part.reason, tokens: part.tokens, wrote }
      wrote = false
      const model = stringValue(event.model) ?? undefined
      out.push(...served(model))
      const usage = opencodeStepUsage(part)
      if (usage) out.push(raw(usageEnvironmentEvent({
        input: usage.input_tokens, freshInput: usage.fresh_input_tokens, cacheRead: usage.cache_read_input_tokens,
        cacheWrite: usage.cache_write_input_tokens, output: usage.output_tokens, reasoning: usage.reasoning_output_tokens,
        estimatedCost: usage.estimated_cost,
      }, model ? { model } : undefined)))
      return out
    }
    if (kind === 'retry') {
      const refusal = failure === null ? longRetryWait({ next: event.next, message: event.message, timestamp: Date.now() }) : null
      if (refusal) {
        failure = `${refusal.type}: ${sanitizeUpstreamErrorDetail(refusal.message)}`
        void native.interruptTurn().catch(() => {})
      }
      return [...out, raw(event)]
    }
    return [...out, ...(live(frame) ?? [])]
  }
}

/** A canonical answer as the native session takes it (`respondToNativeInteraction`). */
export function nativeResponseFor(request: InteractionRequest, response: InteractionResponse): Record<string, unknown> {
  // A question or a plan carries its whole answer; a refusal may still carry the reason for the runner.
  const structured = request.kind === 'question' || request.kind === 'plan'
  const feedback = structured ? response.data?.[PLAN_FEEDBACK_FIELD] : undefined
  if (response.outcome !== 'accepted') return { cancelled: true, ...(typeof feedback === 'string' ? { feedback } : {}) }
  if (structured) return { answers: response.data ?? {} }
  const field = request.answerSpec.fields[0]
  const value = response.data?.[field?.name ?? 'value']
  if (field?.type === 'boolean') return { confirmed: value === true }
  if (field?.type === 'select') return { value: Array.isArray(value) ? value[0] : value }
  return { value }
}

/** The events that add this text to its open part: one, or several when one event cannot hold it. */
function textEvents(
  type: 'text' | 'reasoning',
  { sessionId, run: { id: runId }, content }: NativeTurnInput,
  open: OpenPart,
  gained: string,
): StreamEvent[] {
  return [...growPart(open, gained, () => content.next++)].map(({ index, text, delta }) => ({
    type: 'message.part.updated',
    part: {
      id: boundedRuntimeId(`${runId}:message:${index}:${type}`),
      sessionID: boundedRuntimeId(sessionId),
      messageID: boundedRuntimeId(`${runId}:message:${index}`),
      type,
      text,
    },
    delta,
  }))
}

function toolPart(
  sessionId: string,
  runId: string,
  id: string,
  name: string,
  args: Record<string, unknown>,
  status: 'pending' | 'running' | 'completed' | 'error',
  event?: Record<string, unknown>,
  exitCode?: number,
): Part {
  const input = args
  const now = Date.now()
  let state: ToolState
  if (status === 'pending') {
    state = { status: 'pending', input }
  } else if (status === 'running') {
    state = { status: 'running', input, time: { start: now } }
  } else if (status === 'completed') {
    state = {
      status: 'completed',
      input,
      output: event?.result ?? event?.output ?? null,
      time: { start: now, end: now },
    }
  } else {
    state = {
      status: 'error',
      input,
      error: String(event?.error ?? event?.result ?? 'tool failed'),
      output: event?.result,
      time: { start: now, end: now },
    }
  }
  if (exitCode !== undefined && (state.status === 'completed' || state.status === 'error')) state.metadata = { exitCode }
  return {
    id: boundedRuntimeId(`${runId}:tool:${id}`),
    sessionID: boundedRuntimeId(sessionId),
    messageID: boundedRuntimeId(`${runId}:message:tools`),
    type: 'tool',
    callID: boundedRuntimeId(id),
    tool: boundedRuntimeId(name),
    state,
  }
}

/** One provider permission prompt as a canonical interaction bound to this exact run. */
function permissionInteraction(
  run: Run,
  nativeId: string,
  title: string,
  body: string | null,
  sessionId: string,
  providerName: string,
  environmentId: string,
): { request: InteractionRequest; nativeId: string } | null {
  return boundInteraction(run, nativeId, { kind: 'permission', title, ...(body ? { body } : {}),
    answerSpec: permissionAnswerSpec({ allowFeedback: false }) }, sessionId, providerName, environmentId)
}

type InteractionForm = Pick<InteractionRequestMaterial, 'kind' | 'title' | 'body' | 'answerSpec'>

/** One runner prompt of any kind as a canonical interaction bound to this exact run. */
function boundInteraction(
  run: Run,
  nativeId: string,
  form: InteractionForm,
  sessionId: string,
  providerName: string,
  environmentId: string,
): { request: InteractionRequest; nativeId: string } | null {
  const interactionId = boundedRuntimeId(`${run.id}:interaction:${nativeId}`)
  const binding = {
    runId: run.id,
    provider: providerName,
    environmentId,
    sessionId,
    executionId: run.executionId ?? run.id,
    interactionId,
  }
  const material: InteractionRequestMaterial = { id: interactionId, ...form, responseScopes: ['interaction'], binding }
  const request: InteractionRequest = { ...material, requestDigest: interactionRequestDigest(material) }
  const parsed = InteractionRequestSchema.safeParse(request)
  return parsed.success ? { request: parsed.data, nativeId } : null
}

function durablePlanFromNative(value: Record<string, unknown> | null): DurablePlan | null {
  const parsed = DurablePlanSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function usageEnvironmentEvent(receipt: PiUsageReceipt, identity: PiResponseIdentity | undefined): AgentEnvironmentEvent {
  const rawUsage = {
    model_requests: 1,
    ...(receipt.input === undefined ? {} : { prompt_tokens: receipt.input }),
    ...(receipt.output === undefined ? {} : { completion_tokens: receipt.output }),
    ...(receipt.reasoning === undefined ? {} : { reasoning_tokens: receipt.reasoning }),
    ...(receipt.freshInput === undefined ? {} : { fresh_input_tokens: receipt.freshInput }),
    ...(receipt.cacheRead === undefined ? {} : { cache_read_input_tokens: receipt.cacheRead }),
    ...(receipt.cacheWrite === undefined ? {} : { cache_write_input_tokens: receipt.cacheWrite }),
    estimated: false,
    cost_known: false,
  }
  return {
    type: 'usage',
    data: {
      ...piResponseIdentityDelta(identity),
      modelRequests: 1,
      usage: rawUsage,
      ...(receipt.estimatedCost === undefined ? {} : { estimatedCostUsd: receipt.estimatedCost }),
    },
    ...(receipt.input === undefined || receipt.output === undefined ? {} : { usage: {
      inputTokens: receipt.input,
      outputTokens: receipt.output,
      ...(receipt.reasoning === undefined ? {} : { reasoningTokens: receipt.reasoning }),
      ...(receipt.cacheRead === undefined ? {} : { cacheReadInputTokens: receipt.cacheRead }),
      ...(receipt.cacheWrite === undefined ? {} : { cacheCreationInputTokens: receipt.cacheWrite }),
    } }),
    usageMode: 'delta',
    providerEvent: { usage: rawUsage },
  }
}

function boundedRuntimeId(candidate: string): string {
  const trimmed = candidate.trim()
  if (trimmed.length > 0 && trimmed.length <= 512) return trimmed
  return `id:${canonicalCandidateDigest(candidate).slice('sha256:'.length)}`
}
