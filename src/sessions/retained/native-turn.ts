/**
 * Translation of one native provider turn into canonical runtime events.
 *
 * Anything the translator does not recognise is forwarded as a `raw` event
 * rather than dropped, so a provider that grows a new event shape degrades to
 * an opaque record instead of a silent gap in the transcript.
 */

import {
  agentStructuredOutputReceiptSchema,
  DurablePlanSchema,
  InteractionRequestSchema,
  canonicalCandidateDigest,
  interactionRequestDigest,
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
  type PiResponseIdentity,
  type PiUsageReceipt,
} from '../../backends/pi.js'
import type { Run } from '../../runs/registry.js'
import { sanitizeUpstreamErrorDetail } from '../../backends/claude.js'
import { PLAN_FEEDBACK_FIELD } from '../../backends/claude-interactions.js'
import { DROID_TURN_SETTLED, DroidNativeSession } from '../../backends/droid-native-session.js'
import { LIVE_TURN_SETTLED, LIVE_WIRE_EVENT, LiveNativeSession } from '../../backends/live-session-native.js'
import { OPENCLAW_REPLY, OPENCLAW_TURN_SETTLED, OpenclawNativeSession } from '../../backends/openclaw-native-session.js'
import { OPENCODE_TURN_SETTLED, OpencodeNativeSession } from '../../backends/opencode-native-session.js'
import { OpencodeModelObservations } from '../../backends/opencode-model-observations.js'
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
  /** The provider disclosed its own session id; record it before continuing. */
  onProviderSessionId: (providerSessionId: string) => void
}

type DeferAnswer = (answer: Promise<void>) => void

/**
 * The one turn driver: it owns the loop, the raw fallback, deferred answers
 * and the failing catch. opencode's step is `opencodeStep`, Droid's `droidStep`, OpenClaw's `openclawStep`, and
 * every shared wire client's (live-session-native.ts) is `liveStep`.
 */
export async function* canonicalTurn(input: NativeTurnInput): AsyncIterable<{ event: StreamEvent }> {
  const { native, run, prompt, backendName } = input
  yield { event: { type: 'status', status: 'started' } }
  const answers: Promise<void>[] = []
  const deferAnswer: DeferAnswer = answer => {
    // A response can fail while the stream is paused at a yield. Observe it now,
    // then join the original promise at settlement so its failure still wins over an abort.
    void answer.catch(() => {})
    answers.push(answer)
  }
  const step = native instanceof OpencodeNativeSession ? opencodeStep(input, native, deferAnswer)
    : native instanceof DroidNativeSession ? droidStep(input)
    : native instanceof OpenclawNativeSession ? openclawStep(input)
    : native instanceof LiveNativeSession ? liveStep(input, native, deferAnswer) : null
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
 * Factory Droid's step: one session notification to canonical events, or null to keep it as `raw`. Each
 * assistant text block (by message and block) is one content part fed by its deltas; a tool call is one tool
 * part, pending when Droid streams it, running when it executes and ended by its result. The settle frame
 * carries the turn's usage. A steer's receipt stays raw.
 */
function droidStep(input: NativeTurnInput): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const parts = new Map<string, { index: number; text: string }>()
  const tools = new Map<string, { name: string; args: Record<string, unknown>; status: 'pending' | 'running' | 'completed' | 'error' | null }>()
  let nextContentIndex = 0
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const content = (key: string, kind: 'text' | 'reasoning', delta: string): StreamEvent[] => {
    let entry = parts.get(key)
    if (!entry) parts.set(key, entry = { index: nextContentIndex++, text: '' })
    entry.text += delta
    return [(kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, entry.index, entry.text, delta)]
  }
  const tool = (id: string, status: 'pending' | 'running' | 'completed' | 'error', fields: { name?: string; args?: Record<string, unknown> },
    outcome?: Record<string, unknown>): StreamEvent[] => {
    const known = tools.get(id) ?? { name: 'tool', args: {}, status: null }
    const args = fields.args && Object.keys(fields.args).length > 0 ? fields.args : known.args
    const next = { name: fields.name ?? known.name, args, status }
    tools.set(id, next)
    if (status === known.status && args === known.args) return []
    return [{ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, next.name, args, status, outcome) }]
  }
  return (event) => {
    const type = String(event.type ?? '')
    if (type === DROID_TURN_SETTLED) {
      const usage = recordValue(event.usage)
      const read = (key: string) => numberValue(usage?.[key]) ?? undefined
      const counted = [read('inputTokens'), read('outputTokens')].some((count) => count !== undefined && count > 0)
      return [
        ...(counted ? [raw(usageEnvironmentEvent({ input: read('inputTokens'), output: read('outputTokens'), reasoning: read('thinkingTokens'),
          cacheRead: read('cacheReadTokens'), cacheWrite: read('cacheCreationTokens') }, undefined))] : []),
        settledStatus(typeof event.error === 'string' ? sanitizeUpstreamErrorDetail(event.error) : null),
      ]
    }
    if ((type === 'assistant_text_delta' || type === 'thinking_text_delta') && typeof event.textDelta === 'string') {
      const key = `${type}:${String(event.messageId)}:${String(event.blockIndex)}`
      return event.textDelta ? content(key, type === 'thinking_text_delta' ? 'reasoning' : 'text', event.textDelta) : []
    }
    if (type === 'tool_call') {
      const use = recordValue(event.toolUse)
      const id = stringValue(use?.id)
      if (!id) return null
      return tool(id, tools.get(id)?.status ?? 'pending', { name: stringValue(use?.name) ?? undefined, args: recordValue(use?.input) ?? undefined })
    }
    if (type === 'tool_execution_phase_changed') {
      const id = stringValue(event.toolUseId)
      return id && event.phase === 'executing' ? tool(id, 'running', { name: stringValue(event.toolName) ?? undefined }) : []
    }
    if (type === 'tool_result') {
      const id = stringValue(event.toolUseId)
      if (!id) return null
      const output = typeof event.content === 'string' ? event.content : event.content === undefined ? null : JSON.stringify(event.content)
      return event.isError === true ? tool(id, 'error', {}, { error: output || 'tool failed' }) : tool(id, 'completed', {}, { output })
    }
    // Messages, text and turn boundaries, working state, the queue, settings, MCP status, the title and token gauges
    // are not a turn's output: text arrives as deltas and usage with the settle frame.
    if (['create_message', 'assistant_text_complete', 'thinking_text_complete', 'agent_turn_completed', 'droid_working_state_changed',
      'queued_messages_changed', 'settings_updated', 'mcp_status_changed', 'session_title_updated', 'session_token_usage_changed'].includes(type)) return []
    return null
  }
}

/**
 * OpenClaw's step: each answered `openclaw agent` call of the turn (the prompt, and any `/steer`) is
 * one text part with that call's usage; the settle frame ends the turn with the first failure.
 */
function openclawStep(input: NativeTurnInput): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  let nextContentIndex = 0
  return (event) => {
    const type = String(event.type ?? '')
    if (type === OPENCLAW_TURN_SETTLED) {
      return [settledStatus(typeof event.error === 'string' ? sanitizeUpstreamErrorDetail(event.error) : null)]
    }
    if (type !== OPENCLAW_REPLY) return null
    const text = typeof event.text === 'string' ? event.text : ''
    const usage = recordValue(event.usage)
    return [
      ...(text ? [textEvent(sessionId, run.id, nextContentIndex++, text, text)] : []),
      ...(usage ? [{ type: 'raw', backend: backendName, event: usageEnvironmentEvent({ input: numberValue(usage.input_tokens) ?? undefined,
        freshInput: numberValue(usage.fresh_input_tokens) ?? undefined, cacheRead: numberValue(usage.cache_read_input_tokens) ?? undefined,
        cacheWrite: numberValue(usage.cache_write_input_tokens) ?? undefined, output: numberValue(usage.output_tokens) ?? undefined }, undefined) } satisfies StreamEvent] : []),
    ]
  }
}

/**
 * A live session's step (live-session-native.ts): one shared-driver `WireEvent` to canonical events, or null to
 * keep the frame as `raw`. A run of text or of reasoning is one content part fed by its deltas, and a new part
 * starts when the other kind or a tool call comes between; a tool call is one tool part. The settle frame
 * carries the turn's usage. A steer's receipt stays raw.
 */
function liveStep(
  input: NativeTurnInput,
  native: LiveNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId } = input
  const tools = new Map<string, { name: string; args: Record<string, unknown> }>()
  let open: { kind: 'text' | 'reasoning'; index: number; text: string } | null = null
  let nextContentIndex = 0
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: input.backendName, event })
  return (frame) => {
    const type = String(frame.type ?? '')
    if (type === LIVE_TURN_SETTLED) {
      let failure = typeof frame.error === 'string' ? sanitizeUpstreamErrorDetail(frame.error)
        : frame.stopReason === 'refusal' ? 'the agent refused the prompt' : null
      const usage = recordValue(frame.usage)
      const read = (key: string) => numberValue(usage?.[key]) ?? undefined
      const counted = usage && [read('input'), read('output')].some((count) => count !== undefined && count > 0)
      const out: StreamEvent[] = counted ? [raw(usageEnvironmentEvent({ input: read('input'), output: read('output'), reasoning: read('reasoning'),
        cacheRead: read('cacheRead'), cacheWrite: read('cacheWrite') }, undefined))] : []
      // A session launched with an output schema owes a structured value at every successful turn's end.
      if (native.outputSchemaDigest !== undefined && failure === null) {
        const receipt = agentStructuredOutputReceiptSchema.safeParse({ schemaDigest: native.outputSchemaDigest, value: frame.structured })
        if (!receipt.success) failure = `${input.backendName} completed without the required native structured output`
        else out.push(raw({ type: 'structured_output', data: receipt.data }))
      }
      return [...out, settledStatus(failure)]
    }
    if (type !== LIVE_WIRE_EVENT) return null
    const event = recordValue(frame.event) ?? {}
    const kind = String(event.kind ?? '')
    if (kind === 'text' || kind === 'reasoning') {
      const delta = stringValue(event.delta)
      if (!delta) return []
      if (open?.kind !== kind) open = { kind, index: nextContentIndex++, text: '' }
      open.text += delta
      return [(kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, open.index, open.text, delta)]
    }
    if (kind === 'tool') {
      const id = stringValue(event.id)
      if (!id) return null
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
      const payload = recordValue(event.payload) ?? {}
      const form = interactionForm(payload, event.ask)
      if (form) {
        const interaction = boundInteraction(run, nativeId, form, sessionId, input.providerName, input.environmentId)
        if (interaction) {
          const admitted = admitInteraction(input, interaction, deferAnswer)
          const plan = form.kind === 'plan' ? durablePlanFromNative(recordValue(payload.plan) ?? null) : null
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
 * opencode's step: one `/event` record to canonical events, or null to keep it as `raw`. Text and
 * reasoning arrive as part snapshots plus `message.part.delta` appends, one content index per part;
 * a user message's parts (the prompt and steers) are not output. Each `step-finish` part is one
 * model call's usage. The first failure sticks, as in one-shot; an abort is the run's own.
 */
function opencodeStep(
  input: NativeTurnInput,
  native: OpencodeNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const userMessages = new Set<string>()
  let latestUserId: string | undefined
  let structuredValue: unknown
  const parts = new Map<string, { index: number; kind: 'text' | 'reasoning'; text: string }>()
  const tools = new Map<string, string>()
  const steps = new Set<string>()
  const models = new OpencodeModelObservations()
  let nextContentIndex = 0
  let processing = false
  let failure: string | null = null
  /** The current model call wrote answer text or called a tool. */
  let wrote = false
  /** The turn's last step receipt so far: why it ended, what it spent, and whether that call wrote anything. */
  let lastStep: { reason: unknown; tokens: unknown; wrote: boolean } | undefined
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const modelEvents = (match: ReturnType<OpencodeModelObservations['observeRetained']>): StreamEvent[] =>
    match?.first ? [raw({ type: 'raw', data: { model: match.model, provider_models: [match.model] } })] : []
  const fail = (error: Record<string, unknown> | null): void => {
    if (!error || error.name === 'MessageAbortedError') return
    const message = stringValue(recordValue(error.data)?.message) ?? stringValue(error.name) ?? undefined
    // A canonical status carries no failure type, so an output-cap failure names its type at the start of its detail.
    const capped = message === undefined ? undefined : opencodeOutputCapError(message, error)
    failure ??= capped === undefined ? sanitizeUpstreamErrorDetail(message) : `${OUTPUT_CAP_FAILURE}: ${sanitizeUpstreamErrorDetail(capped)}`
  }
  // Publish only what extends the part's text; a stale or rewritten snapshot adds nothing the deltas did not.
  const content = (partId: string, kind: 'text' | 'reasoning', delta: string | null, snapshot = ''): StreamEvent[] => {
    let entry = parts.get(partId)
    if (!entry) parts.set(partId, entry = { index: nextContentIndex++, kind, text: '' })
    const appended = delta ?? (snapshot.startsWith(entry.text) ? snapshot.slice(entry.text.length) : '')
    if (!appended) return []
    entry.text += appended
    if (entry.kind === 'text') wrote = true
    return [(entry.kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, entry.index, entry.text, appended)]
  }
  return (event) => {
    const type = String(event.type ?? '')
    const props = recordValue(event.properties) ?? {}
    if (type === OPENCODE_TURN_SETTLED) {
      // A turn whose last model call stopped at the output cap before it wrote anything has no answer to complete,
      // whatever its earlier calls did.
      if (!failure && lastStep?.reason === 'length' && !lastStep.wrote)
        failure = `${OUTPUT_CAP_FAILURE}: ${opencodeOutputCapMessage(native.outputTokenCap, lastStep.tokens)}`
      if (!native.outputSchemaDigest || failure) return [settledStatus(failure)]
      const receipt = agentStructuredOutputReceiptSchema.safeParse({
        schemaDigest: native.outputSchemaDigest,
        value: structuredValue,
      })
      if (!receipt.success) return [settledStatus('OpenCode completed without the required native structured output')]
      return [raw({ type: 'structured_output', data: receipt.data }), settledStatus(null)]
    }
    if (type === 'message.updated') {
      const info = recordValue(props.info)
      const id = stringValue(info?.id)
      if (info?.role === 'user') {
        if (id && !userMessages.has(id)) {
          userMessages.add(id)
          latestUserId = id
          structuredValue = undefined
        }
        return []
      }
      fail(recordValue(info?.error))
      if (native.outputSchemaDigest && latestUserId && info?.role === 'assistant' && info.parentID === latestUserId &&
        recordValue(info.time)?.completed !== undefined) {
        structuredValue = info.structured
      }
      return modelEvents(models.observeRetained(event, native.providerSessionId()))
    }
    if (type === 'message.part.delta') {
      const partId = stringValue(props.partID)
      const messageId = stringValue(props.messageID)
      const delta = props.delta
      if (!partId || !messageId || props.field !== 'text' || typeof delta !== 'string') return null
      if (userMessages.has(messageId)) return []
      return content(partId, parts.get(partId)?.kind ?? 'text', delta)
    }
    if (type === 'message.part.updated') {
      const part = recordValue(props.part)
      const partId = stringValue(part?.id)
      const messageId = stringValue(part?.messageID)
      if (!part || !partId || !messageId) return null
      if (userMessages.has(messageId) || part.synthetic === true) return []
      const kind = part.type
      if (kind === 'text' || kind === 'reasoning') return content(partId, kind, null, typeof part.text === 'string' ? part.text : '')
      if (kind === 'tool') {
        const id = stringValue(part.callID) ?? partId
        const name = stringValue(part.tool) ?? 'tool'
        const state = recordValue(part.state) ?? {}
        const shell = opencodeShellOutcome(name, state)
        const status = shell?.error ? 'error' : state.status
        if ((status !== 'pending' && status !== 'running' && status !== 'completed' && status !== 'error') || tools.get(id) === status) return []
        // A call's first part arrives during the model call that made it; later ones may arrive after it ended.
        if (!tools.has(id)) wrote = true
        tools.set(id, status)
        const outcome = status === 'completed' ? { output: state.output }
          : shell?.error ? { error: state.error ?? shell.error, result: state.output }
          : status === 'error' ? { error: state.error } : undefined
        return [{ type: 'message.part.updated',
          part: toolPart(sessionId, run.id, id, name, recordValue(state.input) ?? {}, status, outcome, shell?.exitCode) }]
      }
      if (kind === 'step-start') {
        if (processing) return []
        processing = true
        return [{ type: 'status', status: 'processing' }]
      }
      if (kind === 'step-finish') {
        if (steps.has(partId)) return []
        steps.add(partId)
        lastStep = { reason: part.reason, tokens: part.tokens, wrote }
        wrote = false
        const match = models.observeRetained(event, native.providerSessionId())
        const events = modelEvents(match)
        const usage = opencodeStepUsage(part)
        if (usage) events.push(raw(usageEnvironmentEvent({
          input: usage.input_tokens, freshInput: usage.fresh_input_tokens, cacheRead: usage.cache_read_input_tokens,
          cacheWrite: usage.cache_write_input_tokens, output: usage.output_tokens, reasoning: usage.reasoning_output_tokens,
          estimatedCost: usage.estimated_cost,
        }, match ? { model: match.model } : undefined)))
        return events
      }
      return null
    }
    if (type === 'session.error') {
      fail(recordValue(props.error))
      return []
    }
    if (type === 'permission.asked') {
      const nativeId = stringValue(props.id)
      if (!nativeId) return null
      const permission = (stringValue(props.permission) ?? 'tool').replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').trim().slice(0, 120) || 'tool'
      const body = JSON.stringify({ patterns: props.patterns, metadata: props.metadata }).slice(0, 4_000)
      const interaction = permissionInteraction(run, nativeId, `Permission: ${permission}`, body, sessionId,
        input.providerName, input.environmentId)
      if (interaction) return [admitInteraction(input, interaction, deferAnswer)]
      // opencode waits on every permission request; one the bridge cannot publish is refused.
      deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: 'opencode emitted a permission request cli-bridge cannot publish' }]
    }
    // A retry status stays raw: it names the provider's wait. One past the Bridge's limit fails the turn as
    // `opencode run` does, instead of leaving it asleep until a caller's timeout.
    if (type === 'session.status') {
      const status = recordValue(props.status)
      if (status?.type !== 'retry') return []
      const refusal = failure === null ? longRetryWait({ ...status, timestamp: Date.now() }) : null
      if (refusal) {
        failure = `${refusal.type}: ${sanitizeUpstreamErrorDetail(refusal.message)}`
        void native.interruptTurn().catch(() => {})
      }
      return null
    }
    if (type === 'session.updated' || type === 'session.diff' || type === 'permission.replied') return []
    return null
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

function textEvent(sessionId: string, runId: string, index: number, text: string, delta?: string): StreamEvent {
  const messageID = boundedRuntimeId(`${runId}:message:${index}`)
  return {
    type: 'message.part.updated',
    part: {
      id: boundedRuntimeId(`${runId}:message:${index}:text`),
      sessionID: boundedRuntimeId(sessionId),
      messageID,
      type: 'text',
      text,
    },
    ...(delta !== undefined ? { delta } : {}),
  }
}

function reasoningEvent(sessionId: string, runId: string, index: number, text: string, delta?: string): StreamEvent {
  const messageID = boundedRuntimeId(`${runId}:message:${index}`)
  return {
    type: 'message.part.updated',
    part: {
      id: boundedRuntimeId(`${runId}:message:${index}:reasoning`),
      sessionID: boundedRuntimeId(sessionId),
      messageID,
      type: 'reasoning',
      text,
    },
    ...(delta !== undefined ? { delta } : {}),
  }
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
