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
  CONTRACT_MAX_JSON_BYTES,
  CONTRACT_MAX_STRING_LENGTH,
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
import { policyAllows, type InteractionPolicy, type NativeSession, type NativeTurnOptions } from '../../backends/types.js'
import {
  mergePiResponseIdentity,
  piResponseIdentityDelta,
  piResponseIdentityFromEvent,
  piUsageReceiptsFromEvent,
  type PiResponseIdentity,
  type PiUsageReceipt,
} from '../../backends/pi.js'
import type { Run } from '../../runs/registry.js'
import { piPermissionPublicTitle, piPermissionTokenFromTitle } from '../../backends/pi-interaction.js'
import { normalizeClaudeUsage, sanitizeUpstreamErrorDetail, type ClaudeNativeUsage } from '../../backends/claude.js'
import { CLAUDE_BACKGROUND_WAIT, CLAUDE_TURN_SETTLED, ClaudeNativeSession } from '../../backends/claude-native-session.js'
import {
  CLAUDE_PLAN_ANSWER_SPEC, CLAUDE_PLAN_TOOL, CLAUDE_QUESTION_TOOL, PLAN_FEEDBACK_FIELD, claudeQuestionAnswerSpec, claudeQuestions,
} from '../../backends/claude-interactions.js'
import { ACP_PERMISSION, ACP_TURN_SETTLED, AcpNativeSession } from '../../backends/acp-native-session.js'
import { CODEX_CHILD_TURN, CODEX_TURN_SETTLED, CodexNativeSession, isCodexToolApproval } from '../../backends/codex-native-session.js'
import {
  CODEX_PLAN_ANSWER_SPEC, CODEX_PLAN_REQUEST, CODEX_QUESTION_REQUEST, codexQuestionAnswerSpec, codexQuestions,
} from '../../backends/codex-interactions.js'
import { KIMI_TURN_SETTLED, KimiNativeSession } from '../../backends/kimi-native-session.js'
import { DROID_TURN_SETTLED, DroidNativeSession } from '../../backends/droid-native-session.js'
import { EXO_TURN_SETTLED, EXO_TURN_SUPERSEDED, ExoServeSession, exoAssistantParts } from '../../backends/exo-serve-session.js'
import { OPENCLAW_REPLY, OPENCLAW_TURN_SETTLED, OpenclawNativeSession } from '../../backends/openclaw-native-session.js'
import { OPENCODE_TURN_SETTLED, OpencodeNativeSession } from '../../backends/opencode-native-session.js'
import { OpencodeModelObservations } from '../../backends/opencode-model-observations.js'
import { longRetryWait, OUTPUT_CAP_FAILURE, opencodeOutputCapError, opencodeOutputCapMessage, opencodeShellOutcome,
  opencodeStepUsage } from '../../backends/opencode.js'
import { numberValue, recordValue, stringValue } from './json-values.js'
import { ClaudeChildTasks } from './claude-child-tasks.js'
import { CodexChildTasks } from './codex-child-tasks.js'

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
  interactionPolicy: InteractionPolicy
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
 * and the failing catch. Pi's step is inline below; Claude's is `claudeStep`, opencode's `opencodeStep`, Kimi's `kimiStep`,
 * Codex's `codexStep`.
 */
export async function* canonicalTurn(input: NativeTurnInput): AsyncIterable<{ event: StreamEvent }> {
  const { native, run, sessionId, prompt, backendName } = input
  yield { event: { type: 'status', status: 'started' } }
  const text = new Map<number, string>()
  const reasoning = new Map<number, string>()
  const toolParts = new Map<string, Part>()
  let nextContentIndex = 0
  let lastTurnFailure: string | null = null
  let responseIdentity: PiResponseIdentity | undefined
  const answers: Promise<void>[] = []
  const deferAnswer: DeferAnswer = answer => {
    // A response can fail while the stream is paused at a yield. Observe it now,
    // then join the original promise at settlement so its failure still wins over an abort.
    void answer.catch(() => {})
    answers.push(answer)
  }
  const claude = native instanceof ClaudeNativeSession ? claudeStep(input, native, deferAnswer)
    : native instanceof OpencodeNativeSession ? opencodeStep(input, native, deferAnswer)
    : native instanceof KimiNativeSession ? kimiStep(input, native, deferAnswer)
    : native instanceof CodexNativeSession ? codexStep(input, native, deferAnswer)
    : native instanceof AcpNativeSession ? acpStep(input, native, deferAnswer)
    : native instanceof DroidNativeSession ? droidStep(input, native, deferAnswer)
    : native instanceof ExoServeSession ? exoStep(input)
    : native instanceof OpenclawNativeSession ? openclawStep(input) : null
  try {
    for await (const raw of native.turn(prompt, run.signal, input.toolChoice, { ...input.turnOptions, interactionPolicy: input.interactionPolicy })) {
      const event = recordValue(raw)
      if (!event) {
        yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      if (claude) {
        for (const translated of claude(event) ?? [{ type: 'raw', backend: backendName, event: raw } satisfies StreamEvent]) yield { event: translated }
        continue
      }
      const type = String(event.type ?? '')
      const observedIdentity = piResponseIdentityFromEvent(event)
      if (observedIdentity) {
        const merged = mergePiResponseIdentity(responseIdentity, observedIdentity)
        if (merged.model !== responseIdentity?.model || merged.systemFingerprint !== responseIdentity?.systemFingerprint) {
          // Preserve the same explicit provider observation as the one-shot path.
          // Configured native models and compatibility routes never enter this projection.
          yield { event: { type: 'raw', backend: backendName, event: {
            type: 'raw', data: piResponseIdentityDelta(merged),
          } } }
        }
        responseIdentity = merged
      }
      if (type === 'session') {
        if (typeof event.id === 'string') input.onProviderSessionId(event.id)
        if (typeof event.id === 'string')
          yield {
            event: { type: 'session.updated', sessionId: boundedRuntimeId(event.id), time: { updated: Date.now() } },
          }
        continue
      }
      if (type === 'agent_start') {
        yield { event: { type: 'status', status: 'started' } }
        continue
      }
      if (type === 'turn_start') {
        yield { event: { type: 'status', status: 'processing' } }
        continue
      }
      if (type === 'message_update') {
        const messageEvent = recordValue(event.assistantMessageEvent)
        if (!messageEvent) {
          yield { event: { type: 'raw', backend: backendName, event: raw } }
          continue
        }
        const messageType = String(messageEvent.type ?? '').replace(/-/g, '_')
        const index = numberValue(messageEvent.contentIndex ?? messageEvent.content_index) ?? nextContentIndex
        nextContentIndex = Math.max(nextContentIndex, index + 1)
        const delta = typeof messageEvent.delta === 'string' ? messageEvent.delta : ''
        if (messageType === 'text_start' || messageType === 'text_delta' || messageType === 'text_end') {
          const current = `${text.get(index) ?? ''}${messageType === 'text_delta' ? delta : messageType === 'text_start' ? '' : ''}`
          text.set(index, current)
          yield {
            event: textEvent(sessionId, run.id, index, current, messageType === 'text_delta' ? delta : undefined),
          }
          continue
        }
        if (messageType === 'thinking_start' || messageType === 'thinking_delta' || messageType === 'thinking_end') {
          const current = `${reasoning.get(index) ?? ''}${messageType === 'thinking_delta' ? delta : ''}`
          reasoning.set(index, current)
          yield {
            event: reasoningEvent(
              sessionId,
              run.id,
              index,
              current,
              messageType === 'thinking_delta' ? delta : undefined,
            ),
          }
          continue
        }
        if (messageType.includes('toolcall') || messageType.includes('tool_call')) {
          const tool = toolFromNative(messageEvent)
          if (tool) {
            const part = toolPart(sessionId, run.id, tool.id, tool.name, tool.args, 'pending')
            toolParts.set(tool.id, part)
            yield { event: { type: 'message.part.updated', part } }
          }
          continue
        }
        yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      if (type === 'tool_execution_start' || type === 'tool_execution_update' || type === 'tool_execution_end') {
        const tool = toolFromNative(event)
        if (tool) {
          const status =
            type === 'tool_execution_start'
              ? 'running'
              : type === 'tool_execution_end'
                ? event.isError
                  ? 'error'
                  : 'completed'
                : 'running'
          const part = toolPart(sessionId, run.id, tool.id, tool.name, tool.args, status, event)
          toolParts.set(tool.id, part)
          yield { event: { type: 'message.part.updated', part } }
        } else yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      if (type === 'extension_ui_request') {
        const interaction = interactionFromPi(
          run,
          event,
          sessionId,
          input.providerName,
          input.environmentId,
        )
        if (interaction) {
          yield { event: admitInteraction(input, interaction, deferAnswer) }
        } else if (isFireAndForgetUi(event)) {
          yield { event: { type: 'raw', backend: backendName, event: raw } }
        } else {
          yield {
            event: {
              type: 'warning',
              code: 'unsupported_interaction',
              message: 'Pi emitted an interaction shape cli-bridge cannot answer safely',
            },
          }
        }
        continue
      }
      if (type === 'turn_end') {
        lastTurnFailure = nativeTurnFailure(event.message)
        for (const receipt of piUsageReceiptsFromEvent(event)) {
          yield { event: { type: 'raw', backend: backendName, event: usageEnvironmentEvent(receipt, responseIdentity) } }
        }
        yield { event: { type: 'model-processing', phase: 'generating' } }
        continue
      }
      if (type === 'plan' || type === 'plan_submitted') {
        const plan = recordValue(event.plan)
        const parsedPlan = durablePlanFromNative(plan)
        if (parsedPlan) {
          yield { event: { type: 'plan.submitted', plan: parsedPlan } }
        } else yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      if (type === 'error' || event.error) {
        lastTurnFailure = String(event.message ?? recordValue(event.error)?.message ?? 'pi error')
        yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      if (type === 'agent_end') {
        // Pi may retry or compact after this low-level boundary. Keep the
        // provider record, but wait for agent_settled before publishing a
        // canonical terminal status.
        yield { event: { type: 'raw', backend: backendName, event: raw } }
        continue
      }
      // A successfully handled Pi prompt never starts an agent run and has
      // no agent_settled event. Its response completes the admitted HTTP turn.
      if (type === 'agent_settled' || (
        type === 'response' && event.command === 'prompt' && event.success === true
        && recordValue(event.data)?.disposition === 'handled'
      )) {
        yield { event: settledStatus(lastTurnFailure) }
        continue
      }
      yield { event: { type: 'raw', backend: backendName, event: raw } }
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
    const decision = policyAllows(input.interactionPolicy, kind) ? 'allow' : 'deny'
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

/** Per process: Claude's `total_cost_usd` is cumulative per process, so each `result` sends only its increase. */
const claudeCostTotals = new WeakMap<ClaudeNativeSession, number>()
const claudeChildTasks = new WeakMap<ClaudeNativeSession, ClaudeChildTasks>()
const codexChildTasks = new WeakMap<CodexNativeSession, CodexChildTasks>()

/**
 * Claude's step: one stream-json line to canonical events, or null to keep it
 * as `raw`. Claude prints whole content blocks, so each text block is one
 * part. The first failure sticks, as in one-shot.
 */
function claudeStep(
  input: NativeTurnInput,
  native: ClaudeNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const tools = new Map<string, { name: string; args: Record<string, unknown> }>()
  const models = new Set<string>()
  let failure: string | null = null
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const children = claudeChildTasks.get(native) ?? new ClaudeChildTasks()
  claudeChildTasks.set(native, children)
  return (event) => {
    const type = String(event.type ?? '')
    const out: StreamEvent[] = []
    if (type === 'system' && event.subtype !== 'init') {
      const child = children.update(event, backendName, boundedRuntimeId)
      return child ? [child] : null
    }
    // A subagent's own messages stay raw: its tool calls and text are not the run's.
    if ((type === 'assistant' || type === 'user') && children.ownsMessage(event)) return null
    if (type === 'system' && event.subtype === 'init') {
      const id = stringValue(event.session_id)
      if (id) {
        input.onProviderSessionId(id)
        out.push({ type: 'session.updated', sessionId: boundedRuntimeId(id), time: { updated: Date.now() } })
      }
      out.push({ type: 'status', status: 'processing' })
      return out
    }
    if (type === 'assistant') {
      const message = recordValue(event.message)
      const model = stringValue(message?.model)
      const observation = `${String(message?.id)}:${model}`
      // Served model identity, reported as one-shot and Pi report it.
      if (event.isApiErrorMessage !== true && model && model !== '<synthetic>' && !models.has(observation)) {
        models.add(observation)
        out.push(raw({ type: 'raw', data: { model, provider_models: [model] } }))
      }
      let unrecognised = false
      for (const item of message && Array.isArray(message.content) ? message.content : []) {
        const block = recordValue(item)
        const text = stringValue(block?.text)
        const thinking = stringValue(block?.thinking)
        const id = stringValue(block?.id)
        const name = stringValue(block?.name)
        if (block?.type === 'text' && text) {
          if (event.isApiErrorMessage === true) failure ??= sanitizeUpstreamErrorDetail(text)
          out.push(textEvent(sessionId, run.id, input.content.next++, text, text))
        } else if (block?.type === 'thinking' && thinking) {
          out.push(reasoningEvent(sessionId, run.id, input.content.next++, thinking, thinking))
        } else if (block?.type === 'tool_use' && id && name) {
          const args = recordValue(block.input) ?? {}
          tools.set(id, { name, args })
          out.push({ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, name, args, 'pending') })
        } else if (block?.type !== 'thinking') unrecognised = true
      }
      // Blocks with no canonical form (redacted thinking, server tools) keep the whole line as raw.
      if (unrecognised) out.push(raw(event))
      return out
    }
    if (type === 'user') {
      const message = recordValue(event.message)
      for (const item of message && Array.isArray(message.content) ? message.content : []) {
        const block = recordValue(item)
        const id = block?.type === 'tool_result' ? stringValue(block.tool_use_id) : null
        const tool = id ? tools.get(id) : undefined
        if (!block || !id || !tool) continue
        const failed = block.is_error === true
        const outcome = failed
          ? { error: typeof block.content === 'string' ? block.content : JSON.stringify(block.content), result: block.content }
          : { result: block.content }
        out.push({ type: 'message.part.updated',
          part: toolPart(sessionId, run.id, id, tool.name, tool.args, failed ? 'error' : 'completed', outcome) })
      }
      // The prompt and steer echoes stay raw: they are the consumption receipts.
      return out.length > 0 ? out : null
    }
    if (type === 'control_request') {
      const request = recordValue(event.request)
      const nativeId = stringValue(event.request_id)
      if (request?.subtype !== 'can_use_tool' || !nativeId) return null
      const interaction = interactionFromClaude(run, request, nativeId, sessionId, input.providerName, input.environmentId)
      if (interaction) {
        const admitted = admitInteraction(input, interaction, deferAnswer)
        return interaction.plan ? [{ type: 'plan.submitted', plan: interaction.plan }, admitted] : [admitted]
      }
      // Claude waits on every permission request; one the bridge cannot publish is refused.
      deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: 'Claude emitted a permission request cli-bridge cannot publish' }]
    }
    if (type === 'error') {
      failure ??= sanitizeUpstreamErrorDetail(stringValue(recordValue(event.error)?.message) ?? stringValue(event.message) ?? undefined)
      return null
    }
    if (type === 'result') {
      const total = typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd) ? event.total_cost_usd : undefined
      const previous = claudeCostTotals.get(native) ?? 0
      if (total !== undefined) claudeCostTotals.set(native, Math.max(total, previous))
      const usage = claudeUsageEvent(event, total === undefined || total < previous ? undefined : total - previous)
      if (event.is_error === true || event.subtype !== 'success')
        failure ??= sanitizeUpstreamErrorDetail(stringValue(event.result) ?? `result ${String(event.subtype ?? 'error')}`)
      if (usage) out.push(raw(usage))
      if (native.outputSchemaDigest !== undefined && failure === null) {
        const receipt = agentStructuredOutputReceiptSchema.safeParse({
          schemaDigest: native.outputSchemaDigest,
          value: event.structured_output,
        })
        if (!receipt.success) failure = 'Claude completed without the required native structured output'
        else out.push(raw({ type: 'structured_output', data: receipt.data }))
      }
      return [...out, raw(event)]
    }
    if (type === CLAUDE_BACKGROUND_WAIT) {
      // The tool call that started the task already has its result; what still runs is the command or agent behind it.
      const id = stringValue(event.toolUseId)
      if (!id) return [raw(event)]
      const toolName = tools.get(id)?.name ?? (event.taskType === 'local_bash' ? 'Bash' : 'Agent')
      return [{ type: 'tool-heartbeat', toolName, partId: boundedRuntimeId(`${run.id}:tool:${id}`), elapsedMs: numberValue(event.elapsedMs) ?? 0 }]
    }
    if (type === CLAUDE_TURN_SETTLED) return [settledStatus(failure)]
    return null
  }
}

/**
 * Kimi's step: one frame of Kimi's local-server WebSocket to canonical events, or null to keep it as `raw`.
 * An assistant message or reasoning item is one content part, fed by its snapshots and `item.delta` appends;
 * a tool call item is one tool part. Each `turn.updated` step is one model call's usage. A `user_message`
 * item (the prompt or a steer) stays raw: it is the consumption receipt. The first failure sticks, as in one-shot.
 */
function kimiStep(
  input: NativeTurnInput,
  native: KimiNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const items = new Map<string, string>()
  const parts = new Map<string, { index: number; text: string }>()
  const tools = new Map<string, { name: string; args: Record<string, unknown>; status: 'pending' | 'running' | 'completed' | 'error' | null }>()
  const steps = new Set<string>()
  let failure: string | null = null
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  // Publish only what extends the item's text; a stale or rewritten snapshot adds nothing the deltas did not.
  const content = (itemId: string, kind: 'text' | 'reasoning', delta: string | null, snapshot = ''): StreamEvent[] => {
    let entry = parts.get(itemId)
    if (!entry) parts.set(itemId, entry = { index: input.content.next++, text: '' })
    const appended = delta ?? (snapshot.startsWith(entry.text) ? snapshot.slice(entry.text.length) : '')
    if (!appended) return []
    entry.text += appended
    return [(kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, entry.index, entry.text, appended)]
  }
  const tool = (id: string, fields: Record<string, unknown>, ended: boolean): StreamEvent[] => {
    const known = tools.get(id) ?? { name: 'tool', args: {}, status: null }
    const name = stringValue(fields.name) ?? known.name
    let args = recordValue(fields.input) ?? known.args
    if (!recordValue(fields.input) && typeof fields.input_text === 'string') {
      try { args = recordValue(JSON.parse(fields.input_text)) ?? args } catch { /* still streaming */ }
    }
    const error = stringValue(fields.error)
    const status: 'pending' | 'running' | 'completed' | 'error' = ended ? (error || fields.outcome === 'failed' ? 'error' : 'completed')
      : fields.stage === 'executing' ? 'running' : known.status ?? 'pending'
    tools.set(id, { name, args, status })
    if (status === known.status) return []
    const outcome = status === 'completed' ? { output: fields.output ?? null }
      : status === 'error' ? { error: error ?? 'tool failed', result: fields.output } : undefined
    return [{ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, name, args, status, outcome) }]
  }
  return (event) => {
    const type = String(event.type ?? '')
    if (type === KIMI_TURN_SETTLED) return [settledStatus(failure)]
    if (type === 'turn.started') return [{ type: 'status', status: 'processing' }]
    if (type === 'turn.ended') {
      const turn = recordValue(event.turn)
      if (turn?.outcome === 'failed')
        failure ??= sanitizeUpstreamErrorDetail(stringValue(recordValue(turn.error)?.message) ?? `turn ended: ${String(turn.end_reason ?? 'failed')}`)
      return null
    }
    if (type === 'turn.updated') {
      const step = recordValue(event.step)
      const usage = recordValue(step?.usage)
      const key = `${String(event.turn_id)}:${String(step?.index)}`
      // A retry frame carries no usage and stays raw: it names the provider's wait.
      if (!usage) return null
      if (steps.has(key)) return []
      steps.add(key)
      const fresh = numberValue(usage.input_other) ?? 0, cacheRead = numberValue(usage.input_cache_read) ?? 0
      const cacheWrite = numberValue(usage.input_cache_creation) ?? 0
      return [raw(usageEnvironmentEvent({ input: fresh + cacheRead + cacheWrite, freshInput: fresh, cacheRead, cacheWrite,
        output: numberValue(usage.output) ?? undefined }, undefined))]
    }
    if (type === 'item.started' || type === 'item.ended' || type === 'item.updated' || type === 'item.delta') {
      const item = recordValue(event.item)
      const id = stringValue(item?.item_id) ?? stringValue(event.item_id)
      if (!id) return null
      const kind = stringValue(item?.type) ?? items.get(id)
      if (kind) items.set(id, kind)
      const fields = item ?? recordValue(event.set) ?? {}
      if (kind === 'assistant_message' || kind === 'reasoning') {
        const part = kind === 'reasoning' ? 'reasoning' : 'text'
        if (type === 'item.delta') return event.field === 'text' && typeof event.delta === 'string' ? content(id, part, event.delta) : []
        return content(id, part, null, typeof fields.text === 'string' ? fields.text : '')
      }
      if (kind === 'tool_call') return type === 'item.delta' ? [] : tool(id, fields, type === 'item.ended')
      return null
    }
    if (type === 'interaction') {
      const nativeId = stringValue(event.interaction_id)
      if (!nativeId || event.status !== 'pending') return []
      const request = recordValue(event.request)
      if (event.kind === 'approval') {
        const name = (stringValue(request?.tool_name) ?? 'tool').replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').trim().slice(0, 120) || 'tool'
        const body = [stringValue(request?.action), request?.tool_input_display === undefined ? null : JSON.stringify(request.tool_input_display)]
          .filter((part): part is string => part !== null).join('\n').slice(0, 4_000)
        const interaction = permissionInteraction(run, nativeId, `Permission: ${name}`, body || null, sessionId,
          input.providerName, input.environmentId)
        if (interaction) return [admitInteraction(input, interaction, deferAnswer)]
      }
      // Kimi waits on every interaction; a question, or an approval the bridge cannot publish, is dismissed.
      deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: `Kimi asked a ${String(event.kind)} cli-bridge cannot publish; it was dismissed` }]
    }
    // Session, agent, context and task bookkeeping carry nothing a turn's consumer reads.
    if (['session', 'agent', 'context', 'task', 'task.list', 'todo', 'goal', 'turns'].includes(type)) return []
    return null
  }
}

/**
 * An ACP agent's step: one `session/update` to canonical events, or null to keep it as `raw`. Each
 * assistant message (by `messageId`) or thought is one content part fed by its chunks; a tool call is
 * one tool part. The `session/prompt` result settles the turn with the usage it reports. A steer's
 * receipt stays raw.
 */
function acpStep(
  input: NativeTurnInput,
  native: AcpNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const parts = new Map<string, { index: number; text: string }>()
  const tools = new Map<string, { name: string; args: Record<string, unknown> }>()
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const content = (key: string, kind: 'text' | 'reasoning', delta: string): StreamEvent[] => {
    let entry = parts.get(key)
    if (!entry) parts.set(key, entry = { index: input.content.next++, text: '' })
    entry.text += delta
    return [(kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, entry.index, entry.text, delta)]
  }
  return (event) => {
    const type = String(event.type ?? '')
    if (type === ACP_TURN_SETTLED) {
      const failure = typeof event.error === 'string' ? sanitizeUpstreamErrorDetail(event.error)
        : event.stopReason === 'refusal' ? 'the agent refused the prompt' : null
      const usage = recordValue(event.usage)
      const read = (key: string) => numberValue(usage?.[key]) ?? undefined
      const counted = usage && [read('inputTokens'), read('outputTokens')].some((count) => count !== undefined && count > 0)
      return [
        ...(counted ? [raw(usageEnvironmentEvent({ input: read('inputTokens'), output: read('outputTokens'), reasoning: read('thoughtTokens'),
          cacheRead: read('cachedReadTokens'), cacheWrite: read('cachedWriteTokens') }, undefined))] : []),
        settledStatus(failure),
      ]
    }
    if (type === ACP_PERMISSION) {
      const nativeId = stringValue(event.id)
      if (!nativeId) return []
      const call = recordValue(event.toolCall) ?? {}
      const title = (stringValue(call.title) ?? 'tool').replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').trim().slice(0, 120) || 'tool'
      const body = call.rawInput === undefined ? null : JSON.stringify(call.rawInput).slice(0, 4_000)
      const interaction = permissionInteraction(run, nativeId, `Permission: ${title}`, body, sessionId, input.providerName, input.environmentId)
      if (interaction) return [admitInteraction(input, interaction, deferAnswer)]
      deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: 'the agent asked a permission cli-bridge cannot publish; it was refused' }]
    }
    if (type !== 'session/update') return null
    const update = recordValue(event.update) ?? {}
    const kind = String(update.sessionUpdate ?? '')
    const chunk = recordValue(update.content)
    if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && chunk?.type === 'text' && typeof chunk.text === 'string') {
      const key = `${kind}:${stringValue(update.messageId) ?? ''}`
      return chunk.text ? content(key, kind === 'agent_thought_chunk' ? 'reasoning' : 'text', chunk.text) : []
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = stringValue(update.toolCallId)
      if (!id) return null
      const known = tools.get(id) ?? { name: 'tool', args: {} }
      const name = stringValue(update.title) ?? known.name
      const args = recordValue(update.rawInput) ?? known.args
      tools.set(id, { name, args })
      const output = Array.isArray(update.content)
        ? update.content.map((item) => stringValue(recordValue(recordValue(item)?.content)?.text) ?? '').filter(Boolean).join('\n')
        : undefined
      const status = update.status === 'completed' ? 'completed' : update.status === 'failed' ? 'error'
        : update.status === 'in_progress' ? 'running' : kind === 'tool_call' ? 'pending' : null
      if (!status) return []
      return [{ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, name, args, status,
        status === 'completed' ? { output: output ?? null } : status === 'error' ? { error: output || 'tool failed' } : undefined) }]
    }
    // Plans, usage gauges, session info, commands and config are not a turn's output.
    return []
  }
}

/**
 * Factory Droid's step: one session notification to canonical events, or null to keep it as `raw`. Each
 * assistant text block (by message and block) is one content part fed by its deltas; a tool call is one tool
 * part, pending when Droid streams it, running when it executes and ended by its result. The settle frame
 * carries the turn's usage. A steer's receipt stays raw.
 */
function droidStep(input: NativeTurnInput, native: DroidNativeSession, deferAnswer: DeferAnswer): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const parts = new Map<string, { index: number; text: string }>()
  const tools = new Map<string, { name: string; args: Record<string, unknown>; status: 'pending' | 'running' | 'completed' | 'error' | null }>()
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const content = (key: string, kind: 'text' | 'reasoning', delta: string): StreamEvent[] => {
    let entry = parts.get(key)
    if (!entry) parts.set(key, entry = { index: input.content.next++, text: '' })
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
    if (type === 'droid.interaction') {
      const id = stringValue(event.id), params = recordValue(event.params)
      if (!id || !params) return null
      const uses = Array.isArray(params.toolUses) ? params.toolUses.map(recordValue) : []
      const detail = recordValue(uses[0]?.details)
      let form: InteractionForm | null
      if (event.method === 'droid.ask_user') {
        const fields = (Array.isArray(params.questions) ? params.questions : []).map((raw, i) => {
          const label = stringValue(recordValue(raw)?.question)
          return label ? { type: 'text' as const, name: `q${i + 1}`, label, required: true } : null
        })
        form = fields.length && fields.every(f => f !== null)
          ? { kind: 'question', title: 'Droid asks a question', answerSpec: { fields } } : null
      } else if (uses.some(use => use?.confirmationType === 'exit_spec_mode')) {
        form = { kind: 'plan', title: 'Proceed with the Droid plan?', body: stringValue(detail?.plan)?.slice(0, 4000), answerSpec: CODEX_PLAN_ANSWER_SPEC }
      } else {
        const names = uses.map(use => stringValue(recordValue(use?.toolUse)?.name)).filter(Boolean).join(', ')
        form = { kind: 'permission', title: `Permission: ${names || 'Droid tool'}`.slice(0, 160), body: stringValue(detail?.command)?.slice(0, 4000),
          answerSpec: permissionAnswerSpec({ allowFeedback: false }) }
      }
      const bound = form && boundInteraction(input.run, id, form, input.sessionId, input.providerName, input.environmentId)
      if (bound) return [admitInteraction(input, bound, deferAnswer)]
      deferAnswer(native.respondToNativeInteraction(id, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: 'Droid asked a question the Bridge could not display; the request was declined.' }]
    }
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
 * Exo's step: one thread event to canonical events, or null to keep it as `raw`. Each assistant message's
 * text (or reasoning) is one content part; a tool call is one tool part, running from its request and ended
 * by its result, or by the steer that cancelled its turn. The settle frame carries the turn's usage. A
 * steer's receipt stays raw.
 */
function exoStep(input: NativeTurnInput): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId } = input
  const tools = new Map<string, { name: string; args: Record<string, unknown>; turnId: unknown; ended: boolean }>()
  const tool = (id: string, status: 'running' | 'completed' | 'error', outcome?: Record<string, unknown>): StreamEvent[] => {
    const known = tools.get(id)
    if (!known) return []
    known.ended = status !== 'running'
    return [{ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, known.name, known.args, status, outcome) }]
  }
  return (event) => {
    const type = String(event.type ?? '')
    if (type === EXO_TURN_SETTLED) {
      const usage = recordValue(event.usage)
      const read = (key: string) => numberValue(usage?.[key]) ?? 0
      const cached = read('cacheRead') > 0 && read('cacheRead') <= read('input')
      return [
        ...(read('calls') > 0 ? [{ type: 'raw', backend: input.backendName, event: usageEnvironmentEvent({ input: read('input'), output: read('output'),
          ...(cached ? { cacheRead: read('cacheRead'), freshInput: read('input') - read('cacheRead') } : {}) }, undefined) } satisfies StreamEvent] : []),
        settledStatus(typeof event.error === 'string' ? sanitizeUpstreamErrorDetail(event.error) : null),
      ]
    }
    if (type === 'messages') {
      return exoAssistantParts(event).map((part) => (part.kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, input.content.next++, part.text, part.text))
    }
    if (type === 'tool_requested') {
      const id = stringValue(event.tool_call_id)
      const request = recordValue(event.request)
      if (!id) return null
      tools.set(id, { name: stringValue(request?.function_name) ?? 'tool', args: recordValue(request?.arguments) ?? {}, turnId: event.turnId, ended: false })
      return tool(id, 'running')
    }
    if (type === 'tool_result') {
      const id = stringValue(event.tool_call_id)
      if (!id) return null
      const result = recordValue(event.result)
      const text = Array.isArray(result?.content)
        ? result.content.map((part) => stringValue(recordValue(part)?.text) ?? '').join('')
        : JSON.stringify(event.result ?? null)
      const failed = result?.ok === false || result?.isError === true || typeof result?.error === 'string'
      return failed ? tool(id, 'error', { error: stringValue(result?.error) ?? (text || 'tool failed') }) : tool(id, 'completed', { output: text })
    }
    if (type === EXO_TURN_SUPERSEDED) {
      return [...tools.entries()].filter(([, known]) => known.turnId === event.turnId && !known.ended)
        .flatMap(([id]) => tool(id, 'error', { error: 'the steer cancelled this tool call' }))
    }
    // Turn and session boundaries, errors (the settle frame reports the failure), runtime status, sandbox and
    // artifact records are not a turn's output.
    if (['session_started', 'session_ended', 'turn_started', 'turn_ended', 'error', 'custom', 'artifact_written'].includes(type)
      || type.startsWith('sandbox_')) return []
    return null
  }
}

/**
 * OpenClaw's step: each answered `openclaw agent` call of the turn (the prompt, and any `/steer`) is
 * one text part with that call's usage; the settle frame ends the turn with the first failure.
 */
function openclawStep(input: NativeTurnInput): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  return (event) => {
    const type = String(event.type ?? '')
    if (type === OPENCLAW_TURN_SETTLED) {
      return [settledStatus(typeof event.error === 'string' ? sanitizeUpstreamErrorDetail(event.error) : null)]
    }
    if (type !== OPENCLAW_REPLY) return null
    const text = typeof event.text === 'string' ? event.text : ''
    const usage = recordValue(event.usage)
    return [
      ...(text ? [textEvent(sessionId, run.id, input.content.next++, text, text)] : []),
      ...(usage ? [{ type: 'raw', backend: backendName, event: usageEnvironmentEvent({ input: numberValue(usage.input_tokens) ?? undefined,
        freshInput: numberValue(usage.fresh_input_tokens) ?? undefined, cacheRead: numberValue(usage.cache_read_input_tokens) ?? undefined,
        cacheWrite: numberValue(usage.cache_write_input_tokens) ?? undefined, output: numberValue(usage.output_tokens) ?? undefined }, undefined) } satisfies StreamEvent] : []),
    ]
  }
}

/**
 * Codex's step: one app-server message to canonical events, or null to keep it as `raw`. An agent message or
 * reasoning item is one content part, fed by its deltas and its completed snapshot; a command, MCP tool call, file
 * change, web search or image view item is one tool part, named as the one-shot path names it (`codex exec --json`
 * reports no image view, so `view_image` is Codex's own tool name). Each `thread/tokenUsage/updated`
 * that moved the thread's total is one model call's usage. A `userMessage` item (the prompt or a steer) stays raw: it
 * is the consumption receipt. The first failure sticks, as in one-shot. A question Codex asks in plan mode and the
 * decision on a finished plan are interactions; the plan itself is also a `plan.submitted` event. A sub-agent is a
 * `child-task` (codex-child-tasks.ts); its own items are not the run's and never arrive here.
 */
function codexStep(
  input: NativeTurnInput,
  native: CodexNativeSession,
  deferAnswer: DeferAnswer,
): (event: Record<string, unknown>) => StreamEvent[] | null {
  const { run, sessionId, backendName } = input
  const parts = new Map<string, { index: number; text: string }>()
  const tools = new Map<string, 'pending' | 'running' | 'completed' | 'error'>()
  const models = new Set<string>()
  let lastTotal: string | null = null
  let processing = false
  let failure: string | null = null
  const raw = (event: unknown): StreamEvent => ({ type: 'raw', backend: backendName, event })
  const children = codexChildTasks.get(native) ?? new CodexChildTasks()
  codexChildTasks.set(native, children)
  // Publish only what extends the part's text; a stale or rewritten snapshot adds nothing the deltas did not.
  const content = (key: string, kind: 'text' | 'reasoning', delta: string | null, snapshot = ''): StreamEvent[] => {
    let entry = parts.get(key)
    if (!entry) parts.set(key, entry = { index: input.content.next++, text: '' })
    const appended = delta ?? (snapshot.startsWith(entry.text) ? snapshot.slice(entry.text.length) : '')
    if (!appended) return []
    entry.text += appended
    return [(kind === 'reasoning' ? reasoningEvent : textEvent)(sessionId, run.id, entry.index, entry.text, appended)]
  }
  const tool = (item: Record<string, unknown>, ended: boolean): StreamEvent[] | null => {
    const id = stringValue(item.id)
    const kind = item.type
    if (!id) return null
    const named = kind === 'commandExecution' ? { name: 'bash', args: { command: item.command ?? '' } }
      : kind === 'mcpToolCall' ? { name: [stringValue(item.server), stringValue(item.tool)].filter(Boolean).join('_') || 'mcp',
        args: recordValue(item.arguments) ?? {} }
      : kind === 'fileChange' ? { name: 'apply_patch', args: { changes: item.changes ?? [] } }
      : kind === 'webSearch' ? { name: 'websearch', args: { query: item.query ?? '' } }
      : kind === 'imageView' ? { name: 'view_image', args: { path: item.path ?? '' } }
      : null
    if (!named) return null
    const failed = item.status === 'failed' || item.status === 'declined'
      || (typeof item.exitCode === 'number' && item.exitCode !== 0)
    const status = !ended ? 'running' : failed ? 'error' : 'completed'
    if (tools.get(id) === status) return []
    tools.set(id, status)
    const output = item.result ?? item.aggregatedOutput ?? null
    const outcome = status === 'completed' ? { output }
      : status === 'error' ? { error: stringValue(recordValue(item.error)?.message) ?? `${String(kind)} ${String(item.status ?? 'failed')}`, result: output }
      : undefined
    return [{ type: 'message.part.updated', part: toolPart(sessionId, run.id, id, named.name, named.args, status, outcome) }]
  }
  // Codex waits on every request it makes; one the bridge cannot publish is declined.
  const dialog = (nativeId: string, form: InteractionForm | null, what: string): StreamEvent => {
    const interaction = form && boundInteraction(run, nativeId, form, sessionId, input.providerName, input.environmentId)
    if (interaction) return admitInteraction(input, interaction, deferAnswer)
    deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
    return { type: 'warning', code: 'unsupported_interaction', message: `Codex asked ${what} cli-bridge cannot publish; it was declined` }
  }
  const approval = (method: string, nativeId: string, params: Record<string, unknown>): StreamEvent => {
    const title = method === 'item/commandExecution/requestApproval' ? 'Permission: command'
      : method === 'item/fileChange/requestApproval' ? 'Permission: file change'
      : `Permission: ${[stringValue(params.serverName), stringValue(recordValue(params._meta)?.tool_name)].filter(Boolean).join('.')
        .replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').trim().slice(0, 120) || 'MCP tool'}`
    const meta = recordValue(params._meta)
    const body = [stringValue(params.command), stringValue(params.cwd), stringValue(params.reason), stringValue(params.message),
      meta?.tool_params === undefined ? null : JSON.stringify(meta.tool_params)]
      .filter((part): part is string => Boolean(part)).join('\n').slice(0, 4_000)
    return dialog(nativeId, { kind: 'permission', title, ...(body ? { body } : {}), answerSpec: permissionAnswerSpec({ allowFeedback: false }) }, 'an approval')
  }
  return (event) => {
    if (event.type === CODEX_TURN_SETTLED) {
      const confirmed = native.confirmedModels().filter(model => !models.has(model))
      return [...confirmed.map(model => raw({ type: 'raw', data: { model, provider_models: [model] } })), settledStatus(failure)]
    }
    if (event.type === 'warning') {
      return [{ type: 'warning', code: 'unsupported_interaction', message: `Codex sent ${String(event.method)}, which cli-bridge does not answer; it was refused` }]
    }
    const method = stringValue(event.method)
    const params = recordValue(event.params) ?? {}
    if (!method) return null
    if (event.type === CODEX_CHILD_TURN) return children.turn(method, params, backendName, boundedRuntimeId)
    if (event.id !== undefined) {
      const nativeId = String(event.id)
      if (method === CODEX_QUESTION_REQUEST) {
        const questions = codexQuestions(params)
        return [dialog(nativeId, questions && { kind: 'question', title: (questions[0]?.header ?? 'Question').slice(0, 120),
          body: questions.map((item) => item.question).join('\n').slice(0, 4_000), answerSpec: codexQuestionAnswerSpec(questions) }, 'a question')]
      }
      if (method === CODEX_PLAN_REQUEST) {
        const body = (stringValue(params.plan) ?? '').trim().slice(0, 16_000) || 'Codex finished planning and asks to proceed.'
        return [dialog(nativeId, { kind: 'plan', title: 'Plan', body, answerSpec: CODEX_PLAN_ANSWER_SPEC }, 'a plan decision')]
      }
      if (method === 'mcpServer/elicitation/request' && !isCodexToolApproval(params)) {
        // An MCP server's own form has no Bridge interaction; it is declined.
        deferAnswer(native.respondToNativeInteraction(nativeId, { cancelled: true }))
        return [{ type: 'warning', code: 'unsupported_interaction', message: 'an MCP server asked for input cli-bridge cannot publish; it was declined' }]
      }
      return [approval(method, nativeId, params)]
    }
    if (method === 'turn/started') {
      if (processing) return []
      processing = true
      return [{ type: 'status', status: 'processing' }]
    }
    if (method === 'turn/completed') {
      const turn = recordValue(params.turn)
      if (turn?.status === 'failed')
        failure ??= sanitizeUpstreamErrorDetail(stringValue(recordValue(turn.error)?.message) ?? 'turn failed')
      return null
    }
    if (method === 'error') {
      if (params.willRetry !== true) failure ??= sanitizeUpstreamErrorDetail(stringValue(recordValue(params.error)?.message) ?? 'codex error')
      return null
    }
    if (method === 'item/agentMessage/delta') {
      const id = stringValue(params.itemId)
      return id && typeof params.delta === 'string' ? content(id, 'text', params.delta) : null
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const id = stringValue(params.itemId)
      const key = `${id}:${method === 'item/reasoning/textDelta' ? 'text' : 'summary'}`
      return id && typeof params.delta === 'string' ? content(key, 'reasoning', params.delta) : null
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = recordValue(params.item) ?? {}
      const id = stringValue(item.id)
      if (item.type === 'agentMessage' && id) return content(id, 'text', null, typeof item.text === 'string' ? item.text : '')
      if (item.type === 'reasoning' && id) {
        const summary = Array.isArray(item.summary) ? item.summary.filter((part) => typeof part === 'string').join('\n') : ''
        return summary ? content(`${id}:summary`, 'reasoning', null, summary) : []
      }
      if (item.type === 'plan' && id) {
        const body = (stringValue(item.text) ?? '').trim().slice(0, 16_000)
        const plan = method === 'item/completed' && body ? durablePlanFromNative({
          id: boundedRuntimeId(`${run.id}:plan:${id}`), revision: 1, body, submittedAt: new Date().toISOString(),
        }) : null
        return plan ? [{ type: 'plan.submitted', plan }] : []
      }
      if (item.type === 'subAgentActivity' || item.type === 'collabAgentToolCall') {
        const updates = children.item(item, backendName, boundedRuntimeId)
        return updates.length > 0 ? updates : null
      }
      return tool(item, method === 'item/completed')
    }
    if (method === 'thread/tokenUsage/updated') {
      const usage = recordValue(params.tokenUsage)
      const total = JSON.stringify(usage?.total ?? null)
      const last = recordValue(usage?.last)
      if (!last || total === lastTotal) return []
      lastTotal = total
      const inputTokens = numberValue(last.inputTokens), cacheRead = numberValue(last.cachedInputTokens)
      return [raw(usageEnvironmentEvent({
        input: inputTokens ?? undefined,
        freshInput: inputTokens !== null && cacheRead !== null && inputTokens >= cacheRead ? inputTokens - cacheRead : undefined,
        cacheRead: cacheRead ?? undefined,
        cacheWrite: numberValue(last.cacheWriteInputTokens) ?? undefined,
        output: numberValue(last.outputTokens) ?? undefined,
        reasoning: numberValue(last.reasoningOutputTokens) ?? undefined,
      }, undefined))]
    }
    if (method === 'model/rerouted') {
      // Keep reroutes even if an earlier call in this turn also confirmed the original model.
      const model = stringValue(params.toModel)
      if (!model || models.has(model)) return []
      models.add(model)
      return [raw({ type: 'raw', data: { model, provider_models: [model] } })]
    }
    // Thread, account, MCP startup and output-stream bookkeeping carry nothing a turn's consumer reads.
    if (['thread/started', 'thread/status/changed', 'account/rateLimits/updated', 'mcpServer/startupStatus/updated',
      'serverRequest/resolved', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/mcpToolCall/progress',
      'turn/diff/updated', 'remoteControl/status/changed', 'thread/settings/updated', 'thread/readState/changed', 'item/plan/delta'].includes(method)) return []
    return null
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
    if (!entry) parts.set(partId, entry = { index: input.content.next++, kind, text: '' })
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
    if (type === 'question.asked') {
      const id = stringValue(props.id)
      if (!id) return null
      const fields = (Array.isArray(props.questions) ? props.questions : []).map((raw, i) => {
        const q = recordValue(raw), label = stringValue(q?.question)
        if (!label) return null
        const name = `q${i + 1}`
        const options = (Array.isArray(q?.options) ? q.options : []).flatMap(option => {
          const value = stringValue(recordValue(option)?.label)
          return value ? [{ label: value, value }] : []
        })
        return options.length
          ? { type: 'select' as const, name, label, required: true, multi: q?.multiple === true, allowCustom: q?.custom !== false, options }
          : { type: 'text' as const, name, label, required: true }
      })
      const interaction = fields.length && fields.every(field => field !== null)
        ? boundInteraction(run, id, { kind: 'question', title: 'OpenCode asks a question', answerSpec: { fields } }, sessionId, input.providerName, input.environmentId) : null
      if (interaction) return [admitInteraction(input, interaction, deferAnswer)]
      deferAnswer(native.respondToNativeInteraction(id, { cancelled: true }))
      return [{ type: 'warning', code: 'unsupported_interaction', message: 'OpenCode asked a question the Bridge could not display; the question was declined.' }]
    }
    if (type === 'permission.asked') {
      const nativeId = stringValue(props.id)
      if (!nativeId) return null
      const permission = (stringValue(props.permission) ?? 'tool').replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').trim().slice(0, 120) || 'tool'
      const body = JSON.stringify({ patterns: props.patterns, metadata: props.metadata }).slice(0, 4_000)
      const interaction = permission === 'plan_enter' || permission === 'plan_exit'
        ? boundInteraction(run, nativeId, { kind: 'plan', title: permission === 'plan_enter' ? 'Enter plan mode?' : 'Proceed with the plan?', body, answerSpec: CODEX_PLAN_ANSWER_SPEC }, sessionId, input.providerName, input.environmentId)
        : permissionInteraction(run, nativeId, `Permission: ${permission}`, body, sessionId, input.providerName, input.environmentId)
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

function interactionFromClaude(
  run: Run,
  request: Record<string, unknown>,
  nativeId: string,
  sessionId: string,
  providerName: string,
  environmentId: string,
): { request: InteractionRequest; nativeId: string; plan?: DurablePlan } | null {
  const tool = (stringValue(request.display_name) ?? stringValue(request.tool_name) ?? 'tool')
    .replace(/[^\p{L}\p{N} .,_:\/-]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 120) || 'tool'
  const input = recordValue(request.input)
  const bind = (form: InteractionForm) => boundInteraction(run, nativeId, form, sessionId, providerName, environmentId)
  if (request.tool_name === CLAUDE_QUESTION_TOOL) {
    const questions = claudeQuestions(input ?? undefined)
    return questions && bind({
      kind: 'question',
      title: (questions[0]?.header ?? 'Question').slice(0, 120),
      body: questions.map((item) => item.question).join('\n').slice(0, 4_000),
      answerSpec: claudeQuestionAnswerSpec(questions),
    })
  }
  if (request.tool_name === CLAUDE_PLAN_TOOL) {
    const text = (stringValue(input?.plan) ?? '').trim().slice(0, 16_000)
    const bound = bind({ kind: 'plan', title: 'Plan', body: text || 'Claude finished planning and asks to proceed.', answerSpec: CLAUDE_PLAN_ANSWER_SPEC })
    const plan = text ? durablePlanFromNative({
      id: boundedRuntimeId(`${run.id}:plan:${stringValue(request.tool_use_id) ?? nativeId}`), revision: 1, body: text, submittedAt: new Date().toISOString(),
    }) : null
    return bound && plan ? { ...bound, plan } : bound
  }
  const body = [stringValue(request.description), input ? JSON.stringify(input) : null]
    .filter((part): part is string => part !== null)
    .join('\n')
    .slice(0, 4_000)
  return permissionInteraction(run, nativeId, `Permission: ${tool}`, body || null, sessionId, providerName, environmentId)
}

/** Claude's per-result usage receipt; `cost` is this result's share of Claude Code's own estimate. */
function claudeUsageEvent(result: Record<string, unknown>, cost: number | undefined): AgentEnvironmentEvent | null {
  const usage = normalizeClaudeUsage((recordValue(result.usage) ?? undefined) as ClaudeNativeUsage | undefined)
  if (!usage) return null
  const rawUsage = {
    ...(usage.input_tokens === undefined ? {} : { prompt_tokens: usage.input_tokens }),
    ...(usage.output_tokens === undefined ? {} : { completion_tokens: usage.output_tokens }),
    ...(usage.fresh_input_tokens === undefined ? {} : { fresh_input_tokens: usage.fresh_input_tokens }),
    ...(usage.cache_read_input_tokens === undefined ? {} : { cache_read_input_tokens: usage.cache_read_input_tokens }),
    ...(usage.cache_write_input_tokens === undefined ? {} : { cache_write_input_tokens: usage.cache_write_input_tokens }),
    estimated: false,
    cost_known: false,
  }
  return {
    type: 'usage',
    data: { usage: rawUsage, ...(cost === undefined ? {} : { estimatedCostUsd: cost }) },
    ...(usage.input_tokens === undefined || usage.output_tokens === undefined ? {} : { usage: {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      ...(usage.cache_read_input_tokens === undefined ? {} : { cacheReadInputTokens: usage.cache_read_input_tokens }),
      ...(usage.cache_write_input_tokens === undefined ? {} : { cacheCreationInputTokens: usage.cache_write_input_tokens }),
    } }),
    usageMode: 'delta',
    providerEvent: { usage: rawUsage },
  }
}

/** The inverse of {@link interactionFromPi} — a canonical answer as Pi expects it. */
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

/**
 * A tool's text within the envelope contract. `part.state.error` takes CONTRACT_MAX_STRING_LENGTH (16,384); a command
 * that exits non-zero with its whole output as the error passed it: on 2026-12-20 four boxed codex lanes ended mid-work on
 * outputs of 17,973 to 66,192 characters, the event refused as `too_big` and the run failed. The whole event is bounded at
 * CONTRACT_MAX_JSON_BYTES serialized, so the output beside it keeps at most TOOL_OUTPUT_CHARS, which a string of control
 * characters (six bytes each once escaped) still fits. Both keep the tail, where a failure is reported, and say what was cut.
 */
const TOOL_OUTPUT_CHARS = Math.floor(CONTRACT_MAX_JSON_BYTES / 8)

function tail(text: string, max: number, where: string): string {
  if (text.length <= max) return text
  const head = `[${text.length} chars, cut to the tail${where}] …`
  let start = text.length - (max - head.length)
  const unit = text.charCodeAt(start)
  if (unit >= 0xdc00 && unit <= 0xdfff) start += 1  // never begin on the second half of a surrogate pair
  return head + text.slice(start)
}

/** A tool's output within TOOL_OUTPUT_CHARS, success or failure (a structured result is cut as its JSON text). */
function boundedToolOutput(output: unknown): unknown {
  if (typeof output === 'string') return tail(output, TOOL_OUTPUT_CHARS, '')
  if (output === null || output === undefined) return output
  const text = JSON.stringify(output)
  return text !== undefined && text.length > TOOL_OUTPUT_CHARS ? tail(text, TOOL_OUTPUT_CHARS, '') : output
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
      output: boundedToolOutput(event?.result ?? event?.output ?? null),
      time: { start: now, end: now },
    }
  } else {
    const error = String(event?.error ?? event?.result ?? 'tool failed')
    const cut = error.length > CONTRACT_MAX_STRING_LENGTH
    // More of the text stays in output when only the error carried it.
    const output = event?.result ?? (cut ? error : undefined)
    state = {
      status: 'error',
      input,
      error: tail(error, CONTRACT_MAX_STRING_LENGTH, cut && event?.result === undefined ? '; output holds more' : ''),
      output: boundedToolOutput(output),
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

function toolFromNative(
  event: Record<string, unknown>,
): { id: string; name: string; args: Record<string, unknown> } | null {
  const nested =
    recordValue(event.toolCall) ??
    recordValue(event.tool_call) ??
    recordValue(event.partial) ??
    recordValue(event.content) ??
    event
  const nestedContent = Array.isArray(nested.content) ? recordValue(nested.content[0]) : null
  const candidate = nestedContent ?? nested
  const id = stringValue(
    event.toolCallId ??
      event.toolCallID ??
      event.tool_call_id ??
      candidate.id ??
      candidate.callID ??
      candidate.toolCallId,
  )
  const name = stringValue(event.toolName ?? event.tool_name ?? candidate.name ?? candidate.tool)
  if (!id || !name) return null
  const rawArgs =
    event.args ?? event.input ?? event.arguments ?? candidate.args ?? candidate.arguments ?? candidate.input ?? {}
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs) as unknown
      return { id, name, args: recordValue(parsed) ?? { raw: rawArgs } }
    } catch {
      return { id, name, args: { raw: rawArgs } }
    }
  }
  return { id, name, args: recordValue(rawArgs) ?? {} }
}

function interactionFromPi(
  run: Run,
  event: Record<string, unknown>,
  sessionId: string,
  providerName: string,
  environmentId: string,
): { request: InteractionRequest; nativeId: string } | null {
  const nativeId = stringValue(event.id)
  const method = stringValue(event.method)
  if (!nativeId || method !== 'select') return null
  const title = stringValue(event.title)
  if (!title || !piPermissionTokenFromTitle(title)) return null
  return permissionInteraction(run, nativeId, piPermissionPublicTitle(title), stringValue(event.message), sessionId,
    providerName, environmentId)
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

function isFireAndForgetUi(event: Record<string, unknown>): boolean {
  return ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'].includes(String(event.method ?? ''))
}

function nativeTurnFailure(message: unknown): string | null {
  const value = recordValue(message)
  if (!value) return null
  const stopReason = typeof value.stopReason === 'string' ? value.stopReason : undefined
  const errorMessage = typeof value.errorMessage === 'string' ? value.errorMessage.trim() : ''
  if (stopReason !== 'error' && errorMessage === '') return null
  return errorMessage !== '' ? errorMessage : `stopReason=${stopReason ?? 'error'}`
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
