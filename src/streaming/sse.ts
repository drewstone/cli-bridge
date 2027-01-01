/**
 * SSE helpers — convert a stream of ChatDelta into OpenAI-shaped
 * chat.completion.chunk events, and write them to a Response body.
 *
 * Matches the shape OpenAI / LiteLLM / tangle-router clients expect:
 *   data: {"id":"chatcmpl-...","object":"chat.completion.chunk",...}
 *   data: [DONE]
 */

import type { ChatDelta } from '../backends/types.js'
import { addUsage, type CollectedUsage } from '../usage.js'

export interface ChunkMeta {
  id: string
  model: string | undefined
  created: number
}

/**
 * Most UTF-16 code units of a tool result's `output` or `error` the wire carries. Consumers
 * validate each tool part against the agent-interface event-content bound (1 MiB serialized, see
 * CONTRACT_MAX_JSON_BYTES) and end the whole run when one part exceeds it: on 23 Dec four
 * Braid lanes died on "part.state.output: event content exceeds its serialized byte bound"
 * (ops-board #12254). A code unit serializes to at most 6 bytes (a \u escape), so 64 Ki
 * units stay under 384 KiB of JSON whatever the text holds.
 */
export const TOOL_RESULT_TEXT_MAX_UNITS = 64 * 1024
const TOOL_RESULT_TAIL_UNITS = 16 * 1024

/** Keep the head and tail of an oversized text with a marker naming what was cut; the run goes on. */
export function boundToolResultText(text: string): string {
  if (text.length <= TOOL_RESULT_TEXT_MAX_UNITS) return text
  let head = TOOL_RESULT_TEXT_MAX_UNITS - TOOL_RESULT_TAIL_UNITS
  let tail = text.length - TOOL_RESULT_TAIL_UNITS
  // Never split a surrogate pair.
  if (isHighSurrogate(text.charCodeAt(head - 1))) head -= 1
  if (isLowSurrogate(text.charCodeAt(tail))) tail += 1
  const omitted = tail - head
  return `${text.slice(0, head)}\n[cli-bridge: ${omitted} of ${text.length} characters omitted from this tool result]\n${text.slice(tail)}`
}

function boundToolResult(result: NonNullable<ChatDelta['tool_results']>[number]): NonNullable<ChatDelta['tool_results']>[number] {
  return {
    ...result,
    ...(result.output === undefined ? {} : { output: boundToolResultText(result.output) }),
    ...(result.error === undefined ? {} : { error: boundToolResultText(result.error) }),
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Convert a `ChatDelta` into an OpenAI-shaped chat.completion.chunk
 * `data: …` line. Returns `null` for a keepalive or bridge-metadata
 * delta; the caller renders those with `deltaToBridgeOnlyFrame`.
 */
export function deltaToOpenAIChunk(delta: ChatDelta, meta: ChunkMeta): string | null {
  const hasFinalOutput = Object.hasOwn(delta, 'final_output')
  const hasStoredCut = delta.stored_cut !== undefined
  const hasContent = delta.content !== undefined
  const hasReasoning = delta.reasoning !== undefined
  const providerModels = [...new Set(delta.provider_models ?? [])]
  const hasIdentity = providerModels.length > 0 || delta.model !== undefined || delta.system_fingerprint !== undefined
  const hasToolCalls = !!delta.tool_calls && delta.tool_calls.length > 0
  const hasToolResults = !!delta.tool_results && delta.tool_results.length > 0
  const hasFinish = delta.finish_reason !== undefined
  const hasUsage = !!delta.usage
  const hasProfileMaterialization = !!delta.profile_materialization

  // Keepalive and `internal_session_id`-only deltas carry no OpenAI
  // content; `deltaToBridgeOnlyFrame` renders them instead.
  if (!hasContent && !hasReasoning && !hasIdentity && !hasToolCalls && !hasToolResults && !hasFinish && !hasUsage && !hasProfileMaterialization && !hasFinalOutput && !hasStoredCut) {
    return null
  }

  const choiceDelta: Record<string, unknown> = {}
  if (hasContent) choiceDelta.content = delta.content
  // `delta.reasoning` is the field OpenRouter and pi already use for
  // streamed reasoning, so pass it through under the same name.
  if (hasReasoning) choiceDelta.reasoning = delta.reasoning
  if (hasToolCalls) {
    choiceDelta.tool_calls = delta.tool_calls!.map((tc, i) => ({
      index: i,
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    }))
  }
  // Bridge extension beside `tool_calls`: the finished call's outcome, keyed by the same id.
  if (hasToolResults) choiceDelta.tool_results = delta.tool_results!.map(boundToolResult)

  // Usage/profile metadata without content/reasoning/tool_calls/finish carries
  // `choices: []`, not an empty choice, so strict OpenAI clients do not parse
  // it as output.
  const metadataOnly = (hasIdentity || hasUsage || hasProfileMaterialization || hasFinalOutput || hasStoredCut) && !hasContent && !hasReasoning && !hasToolCalls && !hasToolResults && !hasFinish
  const usage = delta.usage
  const trustedCostProvenance = usage?.cost_provenance === 'provider-receipt'
    || usage?.cost_provenance === 'billing-receipt'
    ? usage.cost_provenance
    : undefined
  const trustedCost = usage?.cost_known === true
    && trustedCostProvenance !== undefined
    && isNonnegativeFinite(usage.cost)
      ? usage.cost
      : undefined
  const catalogEstimate = usage?.cost_known !== true
    && usage?.cost_provenance === 'catalog-estimate'
    && isNonnegativeFinite(usage.estimated_cost)
      ? usage.estimated_cost
      : undefined
  const payload = {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: delta.model ?? meta.model,
    ...(providerModels.length ? { provider_models: providerModels } : {}),
    ...(providerModels.length === 1 ? { provider_model: providerModels[0] } : {}),
    choices: metadataOnly ? [] : [
      {
        index: 0,
        delta: choiceDelta,
        finish_reason: delta.finish_reason ?? null,
      },
    ],
    ...(usage ? {
      usage: {
        ...(isNonnegativeFinite(usage.model_requests) ? { model_requests: usage.model_requests } : {}),
        ...(isNonnegativeFinite(usage.input_tokens) ? { prompt_tokens: usage.input_tokens } : {}),
        ...(isNonnegativeFinite(usage.output_tokens) ? { completion_tokens: usage.output_tokens } : {}),
        ...(isNonnegativeFinite(usage.reasoning_output_tokens) ? { reasoning_tokens: usage.reasoning_output_tokens } : {}),
        ...(isNonnegativeFinite(usage.input_tokens) && isNonnegativeFinite(usage.output_tokens)
          ? { total_tokens: usage.input_tokens + usage.output_tokens }
          : {}),
        ...(isNonnegativeFinite(usage.fresh_input_tokens)
          ? { fresh_input_tokens: usage.fresh_input_tokens }
          : {}),
        ...(isNonnegativeFinite(usage.cache_read_input_tokens)
          ? { cache_read_input_tokens: usage.cache_read_input_tokens }
          : {}),
        ...(isNonnegativeFinite(usage.cache_write_input_tokens)
          ? { cache_write_input_tokens: usage.cache_write_input_tokens }
          : {}),
        ...(trustedCost !== undefined
          ? {
              cost: trustedCost,
              cost_known: true,
              cost_provenance: trustedCostProvenance,
            }
          : {
              cost_known: false,
              ...(catalogEstimate !== undefined
                ? {
                    estimated_cost: catalogEstimate,
                    cost_provenance: 'catalog-estimate' as const,
                  }
                : {}),
            }),
        ...(usage.cost_scope ? { cost_scope: usage.cost_scope } : {}),
        ...(usage.estimated !== undefined ? { estimated: usage.estimated } : {}),
      },
    } : {}),
    ...(delta.profile_materialization
      ? { profile_materialization: delta.profile_materialization }
      : {}),
    ...(hasFinalOutput ? { final_output: delta.final_output } : {}),
    ...(hasStoredCut ? { stored_cut: delta.stored_cut } : {}),
    ...(delta.system_fingerprint ? { system_fingerprint: delta.system_fingerprint } : {}),
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

/**
 * Render a numbered delta that has no OpenAI content: a keepalive or bridge
 * metadata such as `internal_session_id`. The frame keeps its id so replay
 * stays contiguous, and it carries data because the SSE rules never dispatch
 * a frame without data: a spec-compliant re-encoder drops it, and Runtime then
 * fails the run with a replay gap. OpenAI clients skip the `choices: []` chunk
 * like a usage chunk. The comment line names the frame in the raw stream.
 *
 * A keepalive chunk omits `model`: Runtime turns a frame with `model` into a
 * chunk, and every chunk resets its model-silence bound, which a liveness
 * heartbeat must not do. A metadata chunk names the model like every other
 * chunk, because it is usually the first one and OpenAI SDK clients read the
 * response model from the first chunk.
 */
export function deltaToBridgeOnlyFrame(seq: number, delta: ChatDelta, meta: ChunkMeta): string {
  const keepalive = delta.keepalive
  const note = keepalive ? `keepalive source=${keepalive.source} elapsed=${keepalive.elapsedMs}`
    : delta.continuation ? 'continuation' : 'bridge-metadata'
  const data = JSON.stringify({
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    ...(keepalive ? {} : { model: delta.model ?? meta.model }),
    choices: [],
    ...(delta.continuation ? { continuation: delta.continuation } : {}),
    ...(delta.activity ? { activity: delta.activity } : {}),
  })
  return `id: ${seq}\n: ${note}\ndata: ${data}\n\n`
}

export function makeChunkMeta(model: string | undefined): ChunkMeta {
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    model,
    created: Math.floor(Date.now() / 1000),
  }
}

/**
 * Collect a full delta stream into a single non-streaming chat completion
 * response (for clients that don't want SSE).
 */
export async function collectNonStreaming(
  iter: AsyncIterable<ChatDelta>,
  model: string,
): Promise<unknown> {
  let finalOutput: { value: unknown } | undefined
  let storedCut: ChatDelta['stored_cut']
  let content = ''
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = []
  let finishReason: string | null = null
  let usage: CollectedUsage | undefined
  let profileMaterialization: ChatDelta['profile_materialization']
  let error: ChatDelta['error']
  const providerModels = new Set<string>()
  let responseModel: string | undefined
  let systemFingerprint: string | undefined

  for await (const d of iter) {
    // Backend-liveness signals are transport-layer and have no place in
    // the non-streaming response body. Drop them silently.
    if (Object.hasOwn(d, 'final_output')) finalOutput = { value: d.final_output }
    if (d.stored_cut) storedCut = { ...storedCut, ...d.stored_cut, fields: [...new Set([...storedCut?.fields ?? [], ...d.stored_cut.fields])] }
    if (d.keepalive) continue
    // Reasoning deltas never fold into `message.content` — the non-streaming
    // body keeps the plain OpenAI shape and drops them.
    if (d.content) content += d.content
    if (d.model) responseModel = d.model
    for (const observation of d.provider_models ?? []) providerModels.add(observation)
    if (d.system_fingerprint) systemFingerprint = d.system_fingerprint
    if (d.tool_calls) toolCalls.push(...d.tool_calls)
    if (d.finish_reason) finishReason = d.finish_reason
    if (d.usage) usage = addUsage(usage, d.usage)
    if (d.profile_materialization) profileMaterialization = d.profile_materialization
    if (d.error) error = d.error
  }

  // Usage (estimated or measured) is produced upstream in the run source, so
  // here we only normalise to the OpenAI shape, preserving the `estimated` flag.
  const usageOut = usage
    ? {
        ...(usage.modelRequests > 0 ? { model_requests: usage.modelRequests } : {}),
        ...(usage.inputTokensKnown ? { prompt_tokens: usage.inputTokens } : {}),
        ...(usage.outputTokensKnown ? { completion_tokens: usage.outputTokens } : {}),
        ...(usage.reasoningOutputTokensKnown ? { reasoning_tokens: usage.reasoningOutputTokens } : {}),
        ...(usage.inputTokensKnown && usage.outputTokensKnown
          ? { total_tokens: usage.inputTokens + usage.outputTokens }
          : {}),
        ...(usage.freshInputTokensKnown ? { fresh_input_tokens: usage.freshInputTokens } : {}),
        ...(usage.cacheReadInputTokensKnown
          ? { cache_read_input_tokens: usage.cacheReadInputTokens }
          : {}),
        ...(usage.cacheWriteInputTokensKnown
          ? { cache_write_input_tokens: usage.cacheWriteInputTokens }
          : {}),
        ...(usage.costComplete
          ? {
              cost: usage.cost,
              cost_known: true,
              cost_provenance: usage.costProvenance,
            }
          : {
              cost_known: false,
              ...(usage.estimatedCostComplete
                ? {
                    estimated_cost: usage.estimatedCost,
                    cost_provenance: 'catalog-estimate' as const,
                  }
                : {}),
            }),
        cost_scope: 'total' as const,
        ...(usage.estimated !== undefined ? { estimated: usage.estimated } : {}),
      }
    : undefined

  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: responseModel ?? model,
    ...(providerModels.size ? { provider_models: [...providerModels] } : {}),
    ...(providerModels.size === 1 ? { provider_model: [...providerModels][0] } : {}),
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(toolCalls.length > 0 ? {
            tool_calls: toolCalls.map((tc, i) => ({
              index: i,
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            })),
          } : {}),
        },
        finish_reason: finishReason ?? 'stop',
      },
    ],
    ...(finalOutput && !error ? { final_output: finalOutput.value } : {}),
    ...(storedCut ? { stored_cut: storedCut } : {}),
    ...(usageOut ? { usage: usageOut } : {}),
    ...(profileMaterialization ? { profile_materialization: profileMaterialization } : {}),
    ...(systemFingerprint ? { system_fingerprint: systemFingerprint } : {}),
    // A run that failed says so IN the body. Dropping the reason here is what
    // made `finish_reason: 'error'` with an empty message the caller's whole
    // explanation for a bridge-side failure.
    ...(error ? { error } : {}),
  }
}

function isNonnegativeFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}
