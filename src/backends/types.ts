/**
 * Backend interface — every CLI or passthrough provider implements this.
 *
 * Backends receive an OpenAI-shaped chat request + an external session
 * id. They yield OpenAI-shaped stream chunks. The bridge handles:
 *   - request validation
 *   - SSE framing
 *   - session-id translation (external ↔ backend-internal)
 *   - bearer auth on the outer HTTP layer
 *
 * Backends own:
 *   - subprocess lifecycle + timeouts
 *   - translating their CLI's native output format to OpenAI deltas
 *   - the decision of whether they can serve a given model id
 */

import type { SessionRecord } from '../sessions/store.js'
import type { NativeRunCapture, RunSnapshot } from '../runs/types.js'
import type { BridgeMode } from '../modes.js'
import type { JailSpec } from '../jail/index.js'
import type { EffectiveNativeStore } from '../jail/types.js'
import type { ExecutorSlot } from '../executors/types.js'
import type { NativeResumeBackend } from './runner-continuation.js'
import type { CallerTrace } from '../trace/ids.js'
import type {
  AgentEnvironmentCapabilities,
  AgentProfile,
  AgentProfileMcpServer,
  ContextTransferRequest,
  InteractionRequest,
  NativeContextBoundaryProof,
  ReasoningEffort,
  RequestedInteractions,
} from '@tangle-network/agent-interface'

/** Request-scoped model credential supplied only by the trusted local bridge caller. */
export interface ProtectedModelCredential {
  /** The raw token lives only for this in-memory request. */
  token: string
  /** The token digest binds durable run identity without retaining the secret. */
  digest: `sha256:${string}`
  /** The exact HTTPS gateway selected for this request. */
  baseUrl: string
  /** The gateway URL digest binds durable run identity without retaining the URL. */
  baseUrlDigest: `sha256:${string}`
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'file'
      filename?: string
      mediaType?: string
      url?: string
      path?: string
      content?: string
    }
  | {
      type: 'image'
      image?: string
      filename?: string
      mediaType?: string
      mimeType?: string
      url?: string
      path?: string
    }
  | { type: 'image_url' | 'input_image'; image_url: string | { url: string } }

export type ChatMessageContent = string | ChatContentPart[] | null

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  /** OpenAI allows null content on assistant messages with tool_calls. */
  content: ChatMessageContent
  /** Assistant tool-call decisions, kept verbatim across rounds. */
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
  name?: string
}

// The canonical reasoning ladder lives in @tangle-network/agent-interface (none → ultracode);
// cli-bridge re-exports it so the wire contract speaks one vocabulary across the stack.
export type { ReasoningEffort }

/**
 * One MCP server entry. Matches Claude Code's `mcp-config.json` so the
 * same JSON loaded by Claude can be passed straight through cli-bridge.
 * `type` is optional — when missing, stdio is implied if `command` is
 * set and http is implied if `url` is set.
 */
export interface McpServerSpec {
  type?: 'stdio' | 'http' | 'sse'
  /** stdio: executable to spawn. */
  command?: string
  /** stdio: argv (after `command`). */
  args?: string[]
  /** stdio: environment overrides for the spawned MCP server. */
  env?: Record<string, string>
  /** http/sse: endpoint URL. */
  url?: string
  /** http/sse: extra request headers (auth, etc.). */
  headers?: Record<string, string>
  /** Disable without removing the entry — drop at materialization. */
  enabled?: boolean
  /** Per-tool-call timeout in milliseconds. */
  timeout?: number
}

/**
 * Top-level `mcp` field on the chat request. Mirrors Claude Code's
 * config file shape so callers can carry the same JSON to every
 * backend. See ChatRequest.mcp for the full contract.
 */
export interface McpRequestConfig {
  mcpServers?: Record<string, McpServerSpec>
}

/**
 * Platform-owned attachments a dispatching runtime mounts into a run
 * WITHOUT changing the authored AgentProfile.
 *
 * Each `mcp` entry uses the same canonical server schema as
 * `agent_profile.mcp` and merges into MCP materialization for the run.
 * The channel exists because attachment endpoints are process-ephemeral:
 * a runtime that restarts rebinds its coordination server on a new port,
 * and that new URL must not move any stable identity. So attachments are
 * excluded from the session AgentProfile binding, from every profile
 * materialization receipt digest, and from durable-run request identity.
 * They are also never persisted into durable session state — the caller
 * supplies them on every request that needs the mount.
 *
 * An attachment alias that collides with a server declared by the
 * authored profile or the request `mcp` channel is refused before spawn.
 */
export interface RuntimeAttachments {
  mcp: Record<string, AgentProfileMcpServer>
}

/** Safe proof of the exact AgentProfile workspace plan applied before spawn. */
export interface ProfileMaterializationReceipt {
  schema: 'cli-bridge.profile-materialization.v2'
  /** Canonical identity of the immutable AgentProfile that was actually materialized. */
  effectiveProfileDigest: `sha256:${string}`
  harness: string
  /** Provider selected for execution when it can be determined before spawn. */
  provider: string | null
  /** Exact bridge wire model selected for execution, including its harness prefix. */
  model: string
  /** Canonical intent and the exact native control passed after backend mapping/clamping. */
  reasoningEffort: {
    requested: ReasoningEffort | null
    applied: string | null
  }
  /** Covers planned file contents/modes, flags, environment, and unsupported dimensions. */
  workspacePlanDigest: string
  /** Relative paths only; profile contents and environment values never cross the API. */
  files: Array<{ path: string; mode: number }>
  unsupported: Array<{ dimension: string; reason: string }>
  /** Exact model transport selected before the agent process started. */
  inference?: {
    /** The upstream endpoint reached by the bridge-owned transport. */
    effectiveEndpoint: string
    /** Provider wire protocol used by the selected model. */
    apiMode: string
    /** Authentication stayed in a request-scoped loopback forwarder. */
    transport: 'scoped-loopback'
    /** Exact completion-token cap lowered from the AgentProfile into this run's model catalog. */
    appliedMaxTokens?: number
    /** Filled after Pi exits; absent while materialization is still in progress. */
    observation?: {
      requests: number
      generationRequests: number
      auxiliaryRequests: number
      usageReceipts: number
      rejectedRequests: number
      failedRequests: number
      inFlightRequests: number
      accountingMatched: boolean
      usage: {
        inputTokens?: number
        freshInputTokens?: number
        cacheReadInputTokens?: number
        cacheWriteInputTokens?: number
        outputTokens?: number
        /** Provider-billed dollars are not reported by Pi or the proxy. */
        costKnown: false
        /** Pi's local catalog estimate, never billed spend. */
        estimatedCost?: number
      }
    }
  }
}

/** Final native execution inputs, after profile and credential configuration. Never a wire field. */
export interface NativeSubscriptionInvocation {
  env: NodeJS.ProcessEnv
  cwd: string
  model: string
  args?: string[]
  flags?: readonly string[]
  envPassthroughKeys?: readonly string[]
  provider?: string | null
  endpoint?: string
  credentialOverride?: boolean
  executor?: 'host' | 'test-double'
}

export interface NativeSubscriptionAdmission {
  check(invocation: NativeSubscriptionInvocation): Promise<void>
  require(): void
}

export interface ChatRequest {
  /** Bound only by Bridge admission; caller JSON and worker deltas cannot supply authority. */
  subscriptionAdmission?: NativeSubscriptionAdmission
  model: string
  messages: ChatMessage[]
  stream?: boolean
  temperature?: number
  max_tokens?: number
  /** Reasoning/thinking intensity requested by the caller. Backends map this to their native CLI flag. */
  effort?: ReasoningEffort
  /** External stable session id. If unset, the backend starts fresh. */
  session_id?: string
  /** Caller-supplied provider coordinate for an exact durable run reference. */
  provider?: string
  /** Caller-supplied environment coordinate for an exact durable run reference. */
  environment_id?: string
  /** Caller-supplied execution coordinate for an exact durable run reference. */
  execution_id?: string
  /**
   * Execution mode. If unset, the backend picks its default (byob). In
   * `hosted-safe` mode the backend MUST disable every tool that can
   * touch the FS or shell. A backend that cannot enforce hosted-safe
   * for its underlying CLI MUST throw BackendError('not_configured')
   * rather than quietly run with tools enabled.
   */
  mode?: BridgeMode
  /** Approval policy for native interaction-capable retained or one-shot turns. */
  interaction_policy?: 'interactive' | 'unattended-deny' | 'unattended-allow'
  /**
   * `user` starts the retained runner with the host user's own setup (config.ts `HostConfiguration`). Set only by
   * the retained-session service, from a session a loopback Bridge in that mode created; never read from caller JSON.
   */
  hostConfiguration?: 'user'
  /** Exact interaction kinds admitted for this turn. */
  interactions?: RequestedInteractions
  /**
   * OpenAI-compatible response-format hint. CLI harnesses have no
   * native JSON-schema mode, so `json_schema` is normalized at the
   * route boundary to this prompt-side `json_object` directive.
   */
  responseFormat?: { type: 'text' | 'json_object' }
  /**
   * The wire field is `tool_choice`; the route translates the explicit
   * text-inference request `tool_choice: "none"` to this field. Only a
   * backend that declares {@link Backend.textOnlyToolChoice} may receive
   * it — such a backend MUST put zero tools in its model requests for the
   * turn: standard semantics, no model tool calls at all, so ambient action
   * tools AND caller-bound MCP servers are removed (analysis/trace callbacks
   * belong outside the nested model call, on their own authority). The route
   * refuses the request for every other backend rather than silently
   * ignoring the field. `tool_choice: "auto"` is the native default
   * everywhere and is translated to no field at all, so an ordinary request
   * never carries this.
   *
   * This is a provider tool-list restriction for one turn, not hosted-safe
   * isolation: it constrains what the harness offers the model, and makes
   * no claim about where the harness itself runs.
   */
  toolChoice?: 'none'
  /** Optional canonical AgentProfile materialized through the selected harness's native controls. */
  agent_profile?: AgentProfile
  /**
   * Standard MCP server passthrough. Canonical shape mirrors the
   * Claude Code `mcp-config.json` schema so the same JSON can be fed to
   * every MCP-capable backend. Each backend translates
   * this into its native loader (claude `--mcp-config`, codex
   * `CODEX_HOME/config.toml`, opencode `OPENCODE_CONFIG`, kimi
   * `--mcp-config-file`).
   *
   * This channel is available only when `agent_profile` is absent. With an
   * exact profile, declare every MCP server in `agent_profile.mcp`; a second
   * body/header MCP channel is refused before spawn. A platform that must
   * mount its own endpoint beside an exact profile uses
   * `runtime_attachments.mcp`, which never enters the profile identity.
   *
   * Also accepted via the `X-Mcp-Config` request header (JSON-encoded
   * same shape) for callers that cannot extend the body.
   *
   * Servers a given backend cannot load locally (e.g. Gemini before a
   * verified per-invocation MCP contract, or `http`/`sse` transport on
   * a CLI that only supports stdio) are dropped at materialization time
   * by the backend materializer — fail loud, no silent fallback.
   */
  mcp?: McpRequestConfig
  /**
   * Runtime-owned MCP attachments carried OUTSIDE the session-bound
   * profile. Unlike `mcp`, this channel is allowed beside
   * `agent_profile`: it does not author behavior, it mounts the
   * dispatching platform's own endpoints (for example a coordination
   * MCP server on an ephemeral port). See {@link RuntimeAttachments}
   * for the identity-exclusion contract.
   */
  runtime_attachments?: RuntimeAttachments
  /** Optional working directory for the first turn of a session. Persisted into SessionStore when session_id is present. */
  cwd?: string
  /** Public, non-secret environment entries requested for this execution. */
  env?: Record<string, string>
  /** In-memory coordination bearer lifted off env at chat ingress. Never serialized. */
  runtimeCoordinationBearer?: string
  /** Canonical portable context defaults and per-turn overrides. */
  context?: Record<string, unknown>
  /** Canonical provider options preserved across retained-session restart. */
  providerOptions?: Record<string, unknown>
  /**
   * Where the harness runs. Default `{ kind: 'host' }`. When
   * `{ kind: 'sandbox', repoUrl, ... }` cli-bridge provisions a Tangle
   * sandbox with the matching in-container backend and dispatches the
   * prompt there. Same agent_profile + prompt contract — only the
   * execution location changes.
   */
  execution?:
    | {
        kind: 'host'
        /**
         * Per-request write-jail override. `mode: 'write-jail'` confines
         * the spawned CLI's writes to `root` (default `<cwd>/.agent-home`),
         * `'off'` disables jailing even when `BRIDGE_JAIL_MODE` defaults it
         * on. `root` is clamped inside the request cwd. Resolved to a
         * {@link JailSpec} on `jailSpec` by the chat route.
         */
        jail?: { mode?: 'off' | 'write-jail' | 'fs-jail'; root?: string; network?: 'none' | 'router' | 'relay' }
        netJail?: never
        /** Caller-owned process deadline. Omit to allow the operator fallback, if configured. */
        timeoutMs?: number
        /**
         * How long this turn may WAIT for an executor slot before the bridge
         * answers 429. Capped by `BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS`; omit
         * to take the executor's own default. A caller that already grants a
         * worker a settle grace can spend that grace queueing instead of
         * losing the spawn to a fixed 60-second refusal.
         */
        acquireTimeoutMs?: number
      }
    | {
        kind: 'sandbox'
        repoUrl?: string
        gitRef?: string
        capability?: string
        ttlSeconds?: number
        // Declared on this variant too so a net-jail asked of the sandbox mode
        // reaches the gate and is REFUSED by name. Dropping it from the type
        // would make the request parse and the requirement disappear.
        netJail?: never
        /** Caller-owned task deadline. Omit to allow the operator fallback, if configured. */
        timeoutMs?: number
      }
  /**
   * Resolved write-jail spec for this turn, set by the chat route from
   * `execution.jail` layered over the `BRIDGE_JAIL_*` env defaults (see
   * `resolveJailSpec`). NOT part of the wire schema — the wire field is
   * `execution.jail`. When present, the host/scoped-host spawners wrap the
   * CLI in an OS write-jail; null/absent = no jail.
   */
  jailSpec?: JailSpec | null
  /**
   * Trace context the spawned harness child inherits over its environment
   * (`TRACEPARENT` + legacy `TRACE_ID` / `PARENT_SPAN_ID`), set by the chat
   * route from the request's trace correlation headers. NOT part of the wire
   * schema — the wire is `traceparent` / `x-trace-id` / `x-parent-span-id`.
   * It rides on the request to the spawn seam the way `jailSpec` does.
   * null/absent = the caller sent no correlation and the child env is
   * unchanged.
   */
  childTrace?: CallerTrace | null
  /**
   * Session lineage (`TANGLE_*`) the spawned harness child inherits, set by the chat route from the
   * request's `x-tangle-*` headers (see `trace/lineage.ts`). NOT part of the wire schema. Each
   * backend forwards it to its spawn as `lineageEnv`, beside `jail`. null/absent = the caller sent
   * no lineage and the child env is unchanged.
   */
  childLineage?: Readonly<Record<string, string>> | null
  /**
   * Admission lane this turn was granted, set by the chat route. NOT part of
   * the wire schema — it is derived from `x-tangle-client`.
   *
   * It has to travel with the request because the host admission gate is not
   * the only limiter in the path: the scoped-host executor holds its own
   * concurrency semaphore. A lane honoured at only one of them relocates the
   * starvation instead of removing it.
   */
  admissionClass?: 'reserved' | 'bulk'
  /**
   * How long this turn may wait for an executor slot, in ms, already capped by
   * the server maximum. NOT part of the wire schema — the wire field is
   * `execution.acquireTimeoutMs`, resolved by the chat route the way `jailSpec`
   * is. Absent = the executor's own env default.
   */
  acquireDeadlineMs?: number
  /** Extra backend-specific options — opaque passthrough. */
  metadata?: Record<string, unknown>
  /**
   * Internal loopback-only credential. The route never copies this into the
   * body, session metadata, trace, or durable run record.
   */
  protectedModelCredential?: ProtectedModelCredential
  /** Internal receipt populated by profile provisioning before the harness spawns. */
  profile_materialization_receipt?: ProfileMaterializationReceipt
}

/**
 * One failure a CLI reported, with whatever the provider said about it.
 *
 * `type` is the provider's or the CLI's own discriminant and reaches the caller
 * on the error envelope's `type` channel, which agent-runtime decodes as
 * `upstreamCode`. `upstream` means the failure named no code — it is the
 * bridge's "I cannot classify this", not a classification.
 *
 * Codex is the only backend that fills one in today; the others still collapse
 * every provider refusal into `upstream` through the string arm of
 * {@link terminalOutcome}. The shape is here rather than in `codex.ts` because
 * it is the seam that arm widens to, not because it is already shared.
 */
export interface BackendFailureReason {
  message: string
  type: string
  /**
   * The status the provider itself stated for this failure, when it stated one
   * as a field, for the `status` channel on {@link ChatDelta}'s error — which
   * exists for exactly this: a frame with no status is read as "unknown, assume
   * a bad moment" and a permanently malformed request is retried to its ceiling.
   * The bridge never infers one from prose.
   */
  status?: number
  /** Absolute retry time reported by the native provider. */
  resetAt?: string
}

/**
 * Failure codes the bridge assigns its own meaning to, so a relayed provider
 * code must never be one of them.
 *
 * This is `BackendError`'s taxonomy: the route picks an HTTP status from it and
 * agent-runtime's retry policy reads three of its members as never-retry. The
 * relay channel carries provider and CLI text, so without this a quoted body
 * could choose the bridge's status or end a caller's retries on its behalf.
 * `upstream` is absent deliberately — it is the fallback, not a claim.
 */
export const BRIDGE_RESERVED_FAILURE_CODES: ReadonlySet<string> = new Set([
  'not_configured',
  'subscription_required',
  'cli_missing',
  'timeout',
  'aborted',
  'parse_error',
  'capability_denied',
])

/**
 * The terminal `finish_reason` for a CLI stream that ended on its own, plus the
 * reason when the CLI reported one.
 *
 * Every JSON-event backend held the same expression — `sawError ? 'error' :
 * (emittedToolCall ? 'tool_calls' : 'stop')` — and every one of them DROPPED
 * `sawError`'s text on the floor. The CLI had said exactly what went wrong one
 * event earlier; the bridge turned it into a bare `finish_reason: 'error'` and
 * the caller got HTTP 200 with an empty completion. One implementation, so the
 * next backend inherits the reason instead of the bug.
 *
 * A bare string is a reason with no code, which is how a backend that has not
 * yet parsed its CLI's structured payload reports one. A `BackendFailureReason`
 * carries the code and the provider's own status through to the caller.
 *
 * `Run.pump` still guarantees a non-empty reason on any terminal error delta;
 * this is what makes that reason the CLI's own words rather than the bridge's
 * admission that it cannot attribute the failure.
 */
export function terminalOutcome(
  label: string,
  sawError: string | BackendFailureReason | null,
  emittedToolCall: boolean,
): Pick<ChatDelta, 'finish_reason' | 'error'> {
  if (sawError !== null) {
    const reason: BackendFailureReason =
      typeof sawError === 'string' ? { message: sawError, type: 'upstream' } : sawError
    return {
      finish_reason: 'error',
      error: {
        message: `${label}: ${reason.message}`,
        type: reason.type,
        ...(reason.status === undefined ? {} : { status: reason.status }),
        ...(reason.resetAt === undefined ? {} : { resetAt: reason.resetAt }),
      },
    }
  }
  return { finish_reason: emittedToolCall ? 'tool_calls' : 'stop' }
}

export type RunActivity =
  | { type: 'turn.started' }
  | {
    type: 'tool.started' | 'tool.completed' | 'tool.failed'
    tool: 'command_execution' | 'web_search' | 'file_change' | 'mcp_tool_call'
    /** Per-turn ordinal. Omitted if the native instrument supplied no correlation identity. */
    call?: number
  }

export interface ChatDelta {
  /** Native lifecycle evidence for public progress views. Contains no generated text. */
  activity?: RunActivity
  /** Native final assistant candidate, distinct from progress/tool text. Never parsed by adapters. */
  final_text?: string
  /** Bridge-owned JSON value, published only after successful source drain and process close. */
  final_output?: unknown
  /** Incremental text appended to the assistant message. */
  content?: string
  /**
   * Incremental model reasoning ("thinking") text, streamed ahead of the
   * content it produced. Never part of the assistant message: SSE carries it
   * as `choices[0].delta.reasoning` (the field OpenRouter and pi already use)
   * and `collectNonStreaming` keeps it out of `message.content`. Absent when
   * the backend or model does not produce reasoning.
   */
  reasoning?: string
  /** Backend response/compatibility model; this alone does not certify provider identity. */
  model?: string
  /** Explicit provider-response observations. Absent for legacy or configured-only identity. */
  provider_models?: string[]
  /** Provider response fingerprint, when the upstream protocol exposes one. */
  system_fingerprint?: string
  /** Tool calls the assistant emitted this delta. Each is appended. */
  tool_calls?: Array<{ id: string; name: string; arguments: string }>
  /**
   * Outcomes of tool calls the harness ran itself, one entry per finished call, keyed by the same
   * `id` as the `tool_calls` entry that announced it. SSE carries them as
   * `choices[0].delta.tool_results`, a bridge extension beside `tool_calls`; `collectNonStreaming`
   * keeps them out of `message.content`. Without this the wire says what the agent asked for and
   * never what it got back: measured 2026-09-15 on two Runtime roots, 0 tool-output bytes crossed
   * against 99k-160k held in opencode's own store (cli-bridge#227).
   */
  tool_results?: Array<{
    id: string
    name: string
    status: 'completed' | 'error'
    /** Native process exit code, omitted when the harness reported only a status. */
    exit_code?: number
    /** The tool's output on completion, as the harness rendered it for the model. */
    output?: string
    /** The harness's error text when `status` is `error`. */
    error?: string
  }>
  /** Terminal reason. Emitted once on the final chunk. */
  finish_reason?: 'stop' | 'length' | 'tool_calls' | 'error' | 'timeout'
  /**
   * Why a terminal `error`/`timeout` happened, carried ON the delta so it
   * survives buffering and replay. Without it a failure that happened after the
   * first delta reached the caller as `finish_reason: 'error'` with an empty
   * completion and no reason at all, while the only copy of the message went to
   * the bridge's stdout — an infrastructure failure that reads as a model
   * problem. Set by the run pump; backends may set it directly when they
   * terminate a stream without throwing.
   */
  error?: {
    message: string
    type: string
    /** Router-owned proof that the request stopped before provider dispatch. */
    provider_dispatch?: 'not_started'
    /**
     * The HTTP status this failure would carry if it had refused the request
     * before the response was committed.
     *
     * A streaming request commits to 200 + SSE the moment the run is claimed,
     * so a capacity refusal that happens at the spawn seam can only reach the
     * caller as an error FRAME. Clients classify a transport failure by status
     * — 408/429/5xx retryable, other 4xx terminal — and a frame with no status
     * falls into "unknown, assume a bad moment", which retried a permanently
     * malformed request to its ceiling. Carrying the status makes the frame and
     * the non-streaming response say the same thing.
     */
    status?: number
    /** Absolute retry time reported by the native provider. */
    resetAt?: string
    /** Retryability the native provider explicitly reported. */
    retryable?: boolean
    /** Capacity refusal: the bridge never started the model. */
    capacity?: true
    /** Which executor semaphore refused, with the counts behind the refusal. */
    executor?: {
      name: string
      in_flight: number
      max: number
      queued: number
      deadline_ms: number
    }
  }
  /**
   * Token usage. Optional; a backend may emit one metadata-only record per
   * model call. `estimated` is set when the bridge derived it from text
   * (~4 chars/token) because the backend CLI reported none.
   */
  usage?: {
    /** Provider inference requests represented by this record. */
    model_requests?: number
    input_tokens?: number
    /** Fresh, non-cached input tokens when the backend reports the split. */
    fresh_input_tokens?: number
    /** Input tokens served from a provider cache. */
    cache_read_input_tokens?: number
    /** Input tokens written into a provider cache. */
    cache_write_input_tokens?: number
    output_tokens?: number
    /** Of `output_tokens`, the tokens the model spent reasoning, when the backend reports the split. */
    reasoning_output_tokens?: number
    /**
     * True when this record is exactly ONE provider model call, emitted as that
     * call finished. The trace writes one model-call span per such record. Its
     * tokens are still incremental like any other record's, so a backend that
     * emits these must not also emit a total covering the same calls.
     */
    model_call?: true
    /**
     * Billed USD cost. Valid only with `cost_known: true` and trusted provenance;
     * serializers refuse to promote an unclassified number to billed spend.
     */
    cost?: number
    /** Local catalog estimate. Never used as billed spend or a dollar-budget truth. */
    estimated_cost?: number
    /** True only when `cost` is backed by a provider or billing receipt. */
    cost_known?: boolean
    /** Where the dollar number came from. */
    cost_provenance?: 'provider-receipt' | 'billing-receipt' | 'catalog-estimate'
    /**
     * Incremental by default. `total` proves the cost covers all usage emitted
     * through this record and replaces any incomplete incremental sum.
     */
    cost_scope?: 'incremental' | 'total'
    estimated?: boolean
  }
  /** Safe proof of the AgentProfile files applied before this run. */
  profile_materialization?: ProfileMaterializationReceipt
  /** Backend assigned id for this turn. Written to session store. */
  internal_session_id?: string
  /** Observed host-readable home from the actual spawner, never caller-supplied environment. */
  effective_native_store?: EffectiveNativeStore
  /**
   * Subprocess-liveness signal. Backends emit this when the upstream CLI
   * is silently buffering (no stdout for >N seconds) so the SSE writer
   * can surface a transport-level heartbeat without polluting the
   * OpenAI delta stream. The SSE writer renders it as a numbered frame
   * with a `: keepalive source=<x> elapsed=<ms>` comment and an empty
   * `choices: []` chunk (`deltaToBridgeOnlyFrame`). `collectNonStreaming`
   * drops these entirely.
   *
   * Do NOT use `tool_calls` for liveness — synthetic tool names violate
   * the OpenAI tool_calls contract (every name must be a tool the
   * caller registered) and confuse strict consumers like the Vercel
   * AI SDK.
   */
  keepalive?: { source: string; elapsedMs: number }
  /**
   * The native process tree now running this turn, retained so a restarted
   * bridge can kill and drain it before it continues the turn. Never on the wire.
   */
  runner?: {
    backend: string; pid: number; scope?: string; mode: BridgeMode; cwd?: string
    /** OpenCode records null for uncapped requests. Older records do not establish the original budget. */
    max_tokens?: number | null
    /** The turn's role:system texts, each split into chunks under the retained-string bound. */
    system?: string[][]
  }
  /**
   * The bridge continued this turn in the same native session after its runner
   * died. The interrupted tool calls were never re-run by the bridge; the model
   * was told to check their effect. Rendered on the SSE frame and in the run snapshot.
   */
  continuation?: RunContinuation
}

export interface RunContinuation {
  reason: 'runner_exit' | 'bridge_restart'
  previous_pid: number
  /** Signal or exit that ended the previous runner, when the bridge observed it. */
  previous_exit?: string
  native_session_id: string
  interrupted_tool_calls: Array<{ id: string; name: string }>
  resumed_at: string
}

export interface BackendHealth {
  name: string
  state: 'ready' | 'unavailable' | 'error'
  detail?: string
  version?: string
}

export type ProfilePermissionPath = 'retained' | 'chat' | 'context-transfer' | 'resume'

export interface Backend {
  readonly name: string
  /** Operator-selected fallback used only when `execution.timeoutMs` is absent. Zero/absent means no deadline. */
  readonly defaultExecutionTimeoutMs?: number
  /**
   * The stream reports each tool call when it starts and its outcome when it ends, so a caller can
   * tell a silent model from a running tool. Served as `toolCallSpans` on `/v1/capabilities`;
   * agent-runtime runs `modelSilenceMs` only on a route that declares it.
   */
  readonly toolCallSpans?: boolean
  /** Both retained turns and ordinary completions enforce a no-tools request. */
  textOnlyTurnRejection?(profile?: AgentProfile | null): string | undefined
  profilePermissionRejection?(profile: AgentProfile, path: ProfilePermissionPath): string | undefined
  /**
   * The stream yields provider_models when the provider reports serving a different model than requested.
   * Served as `modelReroutes` on `/v1/capabilities` only when the caller asks with `?include=modelReroutes`:
   * published consumers parse the default document with agent-interface's strict schema, which rejects the key.
   */
  readonly modelReroutes?: boolean
  /**
   * This backend enforces `tool_choice: "none"` with standard semantics: ZERO
   * tools in its model requests for that turn — ambient action tools and
   * caller-bound MCP servers alike — through a verified native control that
   * also wins over inherited configuration (operator global config, ambient
   * config content, agent defaults, the project layer). Without this flag the
   * chat route REFUSES a `tool_choice: "none"` request instead of letting the
   * backend ignore the field — a route cannot claim a control a harness does
   * not enforce. A function further checks that the request's executor and
   * session can honor the control before the route claims a durable identity.
   */
  readonly textOnlyToolChoice?: boolean | ((request: ChatRequest, session: SessionRecord | null) => void)

  /** The harness can bind an explicit unattended policy to a one-shot launch. */
  readonly oneShotUnattendedPolicy?: boolean
  /** Does this backend want to handle requests for `model`? */
  matches(model: string): boolean

  /** Stop what the backend keeps running between requests; the server calls it once, when it closes. */
  close?(): void | Promise<void>

  /** Sync health check — exit-code probe on the CLI, etc. */
  health(signal?: AbortSignal): Promise<BackendHealth>

  /** Validate the exact public request before the receiver reserves native work. */
  validateContextTransfer?(request: ContextTransferRequest): void
  contextTransferAvailable?(): boolean
  /** Prepare the owner transport without allocating a native session or importing history. */
  prepareContextTransfer?(
    request: ContextTransferRequest,
    environmentId: string,
    signal: AbortSignal,
  ): Promise<PreparedContextTransfer>

  /**
   * Stream a chat completion. Must be an async iterator of ChatDelta.
   * Implementations MUST tolerate `signal.aborted` and shut down the
   * underlying subprocess cleanly when it fires.
   */
  chat(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
  ): AsyncIterable<ChatDelta>

  /** Declared by a backend whose CLI resumes a session by id; see runner-continuation.ts. */
  runRunner?: NativeResumeBackend['runRunner']
}

/** Native side effects are separated so the receiver can persist each acknowledgement. */
export interface PreparedContextTransfer {
  readonly profileMaterialization?: ProfileMaterializationReceipt
  createSession(): Promise<{ nativeSessionId: string; createdAt: string }>
  importHistory(nativeSessionId: string): Promise<void>
  close(): Promise<void>
}

/**
 * A provider-native session that remains owned across retained turns.
 *
 * The bridge owns routing and durable events. The provider owns this handle's
 * process protocol and must prove every native side effect before returning.
 */
export interface NativeSession {
  readonly capabilities: AgentEnvironmentCapabilities
  /**
   * The runner process's place in its executor's concurrency bound, when the executor can give it back while
   * the runner idles between turns. The retained session service parks it for a session on a single-user Bridge.
   */
  readonly executorSlot?: ExecutorSlot
  isClosed(): boolean
  /**
   * The runner itself ended its last turn, with an answer or an error, and its context boundary can be read, so the
   * session can take another. A session without this is closed after a failed turn.
   */
  lastTurnEnded?(): boolean
  /** The runner answered in this session, so its own store holds a history that a new process can continue by id. */
  hasHistory?(): boolean
  onClose(listener: (reason: Error) => void): () => void
  /** Resolves once the closed runner and everything it started have ended, except what {@link leftBehind} says. */
  whenClosed(): Promise<void>
  /** After `whenClosed` or `close`: something the runner started may still run where nothing can find it any more. */
  leftBehind?(): boolean
  providerSessionId(): string | null
  /** Capture this turn before its terminal event, without closing the shared runner. */
  captureTurn?(snapshot: RunSnapshot): Promise<NativeRunCapture>
  admitSubscription?(admission: NativeSubscriptionAdmission): Promise<void>
  turn(prompt: string, signal: AbortSignal, toolChoice?: 'none', options?: NativeTurnOptions): AsyncIterable<unknown>
  /**
   * Deliver input to the running turn. `operationId` is the caller's control
   * operation; a provider that observes when the input is applied reports it
   * in the turn's events under that id.
   */
  steer?(prompt: string, operationId?: string): Promise<void>
  abort(): Promise<void>
  respondToNativeInteraction(id: string, response: Record<string, unknown>): Promise<void>
  /** The runner's commands, asked of this live runner. A session without it is listed by {@link NativeSessionBackend.nativeCommands}. */
  commands?(signal?: AbortSignal): Promise<NativeRunnerCommand[]>
  /**
   * Fork the runner's session between turns: the runner opens a new session from this one's history and this
   * one is unchanged. A wire that cannot fork refuses with a `capability_denied` BackendError naming its reason.
   */
  fork?(): Promise<{ nativeSessionId: string }>
  /** Compact the runner's context between turns; refused as `fork` is where the wire cannot. */
  compact?(): Promise<void>
  /** Change the session's model, reasoning effort or permission mode for its next turn; refused as `fork` is. */
  set?(control: NativeSessionControl, value: string): Promise<void>
  contextBoundary(input: {
    runId: string
    provider: string
    environmentId: string
    sessionId: string
    executionId: string
    requestDigest: string
  }): Promise<NativeContextBoundaryProof | null>
  close(): Promise<void>
}

/** What {@link NativeSession.set} changes mid-session. */
export type NativeSessionControl = 'model' | 'effort' | 'mode'

/** One command the runner itself offers. A turn whose text starts with `/name` runs it. */
export interface NativeRunnerCommand {
  name: string
  description?: string
  argumentHint?: string
  aliases?: string[]
  /** Where the runner found it; absent when the runner does not say. */
  source?: 'builtin' | 'user' | 'project' | 'plugin' | 'local' | 'managed' | 'skill'
}

/** Who answers the native runner's prompts during this retained turn. */
export type InteractionPolicy = 'interactive' | 'unattended-deny' | 'unattended-allow'

export function policyAllows(policy: InteractionPolicy, kind: InteractionRequest['kind']): boolean {
  return policy === 'unattended-allow' && kind !== 'question'
}

/** What one retained turn asks of the runner beyond its text. A session that cannot honour a field ignores it. */
export interface NativeTurnOptions {
  interactionPolicy?: InteractionPolicy
  /** Image files, handed to the runner as its own image input instead of a path the model must open. */
  images?: readonly { path: string; mediaType: string }[]
  /** `plan`: the runner plans and asks before it changes anything. Absent or `default`: an ordinary turn. */
  permissionMode?: 'plan' | 'default'
}

/** Backend extension for exact, retained provider-native sessions. */
export interface NativeSessionBackend extends Backend {
  readonly nativeModes: readonly NonNullable<ChatRequest['mode']>[]
  /** True when a retained session of this backend can start with the host user's own setup (`hostConfiguration: 'user'`). */
  readonly userHostConfiguration?: boolean
  /** True when a retained turn's image parts reach the runner as image input ({@link NativeTurnOptions.images}). */
  readonly nativeImageInput?: boolean
  /** True when a retained turn can run in the runner's plan mode ({@link NativeTurnOptions.permissionMode}). */
  readonly nativePlanMode?: boolean
  /** True when a retained session can continue a session the runner started itself (`provider_options.nativeSessionId`). */
  readonly nativeResume?: boolean
  /**
   * The runner keeps its native session state in a directory keyed by the Bridge session id: `always`, or only under
   * the isolated host configuration. A fork the runner writes beside its parent is then not where the fork's own
   * runner looks, so the Bridge refuses fork for it.
   */
  readonly nativeStatePerSession?: 'always' | 'isolated'
  /**
   * The runner's own commands for a session that would start from `req`, asked of the runner without a turn or a
   * model call. The request carries no agent profile and no MCP servers, so nothing is written into the workspace.
   */
  nativeCommands?(req: ChatRequest, signal?: AbortSignal): Promise<NativeRunnerCommand[]>
  nativeCapabilities?(): AgentEnvironmentCapabilities
  /**
   * A client listed the models and is about to open sessions: start what the next new session of a launch this
   * backend has seen will run on. Never throws; the Bridge calls it after it answers `GET /v1/models`.
   */
  expectSessions?(): void
  startNativeSession(
    req: ChatRequest,
    session: SessionRecord | null,
    signal?: AbortSignal,
    capture?: RetainedLaunchCapture,
  ): Promise<NativeSession>
}

/** Issued by the host after an exact retained admission. Never part of the request body. */
export interface RetainedLaunchCapture {
  root?: string
  snapshot: RunSnapshot
  /** An embedded reader may inspect the host-observed home while its redactor is live. */
  observe?: (binding: RetainedJournalBinding, values: readonly string[]) => void
}

export interface RetainedJournalBinding {
  runId: string
  requestDigest: string
  sessionId: string
  profileDigest: string
  cwd: string
  nativeSessionId: string
  store: EffectiveNativeStore
}

/**
 * Prompt-side directive emitted when the caller requests
 * `response_format: { type: 'json_object' }`. Claude Code and Kimi CLI
 * have no native json-mode flag, so we inject this instruction and let
 * the model comply. Clients SHOULD still strip ```json fences as a
 * belt-and-suspenders fallback — non-native json mode is best-effort.
 */
export const JSON_MODE_DIRECTIVE =
  'Respond with ONLY a single JSON object. No prose. No markdown fences.'

/** True when the request asked for `json_object` response format. */
export function wantsJsonObject(req: ChatRequest): boolean {
  return req.responseFormat?.type === 'json_object'
}

export interface SubscriptionFailureMetadata {
  cause: 'api_key_selected' | 'provider_unresolved' | 'subscription_unverified' | 'not_authenticated'
  fix: string
  harness: string
  provider: string | null
}

export class BackendError extends Error {
  readonly providerDispatch?: 'not_started'
  readonly subscription?: SubscriptionFailureMetadata

  constructor(
    message: string,
    public readonly code: 'subscription_required' | 'not_configured' | 'cli_missing' | 'upstream' | 'timeout' | 'aborted' | 'parse_error' | 'capability_denied',
    public readonly cause?: unknown,
    options?: { providerDispatch?: 'not_started'; subscription?: SubscriptionFailureMetadata },
  ) {
    super(message)
    this.name = 'BackendError'
    this.providerDispatch = options?.providerDispatch
    this.subscription = options?.subscription
  }
}
