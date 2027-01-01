/**
 * The one adapter between the shared wire drivers (agent-container's sdk-cli-runner, `wire/<kind>`) and the
 * Bridge's `NativeSession`. The Bridge launches the process (its spawner, jail, environment and credentials) and
 * hands the driver the process's stdio (or an HTTP wire's address) as a `Transport`; the driver speaks the wire.
 * Every native session the Bridge runs on a shared driver opens here, on the same clients the Sandbox uses: the
 * ACP agents (`wireAgentLaunch` in wire-backend.ts, gemini.ts, prime.ts), Claude (`claude-stream`), Codex
 * (`codex-app-server`), Pi (`pi-rpc`), Exo (`exo-serve`) and OpenCode (`opencode-http`, opencode-serve.ts).
 *
 * A turn yields the driver's `WireEvent`s as `{ type: LIVE_WIRE_EVENT, event }` frames, a steer's receipt as
 * `{ type: 'steer', operationId, state }` (`queued` for an agent command applied at its next safe point, `applied`
 * once a second prompt or an interrupt carried it), a subagent's update as `{ type: LIVE_CHILD_TASK, task }`,
 * a model Codex reports beside its driver as `{ type: LIVE_SERVED_MODEL, model }`, and ends with one `{ type: LIVE_TURN_SETTLED }` frame carrying the
 * stop reason and the turn's usage, decoded once by harness-sessions' `decodeUsage` with the usage row the
 * launch names (native-turn.ts reads these frames).
 */

import {
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
  type InteractionResponse,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow, WireLaunch } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { USAGE_ROWS, UsageDecodeError, decodeUsage, usageState, type UsageRow, type UsageState } from '@tangle-network/harness-sessions'
import { connectAcp, type AcpConnection, type AcpMcpServer, type AcpSession } from '@tangle-network/sdk-cli-runner/wire/acp'
import { claudeStreamDriver } from '@tangle-network/sdk-cli-runner/wire/claude-stream'
import { codexAppServerDriver } from '@tangle-network/sdk-cli-runner/wire/codex-app-server'
import { droidJsonRpcDriver } from '@tangle-network/sdk-cli-runner/wire/droid-jsonrpc'
import { exoServeDriver } from '@tangle-network/sdk-cli-runner/wire/exo-serve'
import { opencodeHttpDriver } from '@tangle-network/sdk-cli-runner/wire/opencode-http'
import { piRpcDriver } from '@tangle-network/sdk-cli-runner/wire/pi-rpc'
import { ControlRefusedOnWire, UnsupportedOnWire, type ContentBlock, type LiveSession, type PermissionRule, type SessionStart, type Transport,
  type WireDriver, type WireEvent } from '@tangle-network/sdk-cli-runner/wire/types'
import { readFile } from 'node:fs/promises'
import type { NativeRunnerCommand, NativeSession, NativeSessionControl, NativeTurnOptions } from './types.js'
import { BackendError } from './types.js'
import { NativeChild, publicErrorText, redactedStderrTail } from './native-child.js'
import type { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import type { SpawnResult } from '../executors/types.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'
import { ClaudeChildTasks, type ChildTaskUpdate } from './claude-child-tasks.js'
import { CodexChildTasks } from './codex-child-tasks.js'
import { CodexServedModels } from './codex-diagnostics.js'
import { PLAN_ANSWER_SPEC, planDecision } from './claude-interactions.js'
import { CODEX_IMPLEMENT_PLAN, codexQuestionAnswers, codexQuestionForm } from './codex-interactions.js'

/** One agent's ACP launch, in the registry's shape. */
export type AcpLaunch = Extract<WireLaunch, { kind: 'acp' }>
/** A launch of a wire that keeps one session in one process; the per-turn `exec` wire is not one. */
export type NativeLaunch = Exclude<WireLaunch, { kind: 'exec' }>

/** The shared driver for each session wire other than ACP, which the Bridge opens itself for its MCP servers. */
const DRIVERS = {
  'claude-stream': claudeStreamDriver,
  'codex-app-server': codexAppServerDriver,
  'droid-jsonrpc': droidJsonRpcDriver,
  'exo-serve': exoServeDriver,
  'opencode-http': opencodeHttpDriver,
  'pi-rpc': piRpcDriver,
} as const

/** A frame carrying one of the driver's `WireEvent`s. */
export const LIVE_WIRE_EVENT = 'cli-bridge.live.event'
/** A frame carrying one subagent's update, a `ChildTaskUpdate`. */
export const LIVE_CHILD_TASK = 'cli-bridge.live.child_task'
/** A frame naming a model that answered in the turn, where the driver's events do not. */
export const LIVE_SERVED_MODEL = 'cli-bridge.live.served_model'
/** The Bridge-made frame that ends a turn: `{ stopReason, usage?, structured?, error? }`. */
export const LIVE_TURN_SETTLED = 'cli-bridge.live.turn_settled'

/** An interaction reply's answers, as agent-interface types them. */
type ReplyData = NonNullable<Extract<InteractionResponse, { outcome: 'accepted' }>['data']>

/** Grants that outlive the one request. */
const SESSION_GRANTS = new Set(['allow_session', 'allow_always'])

/** The wires whose usage records are single model calls, each with the response's own facts. */
const CALL_RECORD_WIRES: ReadonlySet<NativeLaunch['kind']> = new Set(['claude-stream', 'opencode-http', 'pi-rpc'] as const)

const CANCEL_GRACE_MS = 2_000
const CLOSE_GRACE_MS = 5_000
const USAGE_SETTLE_MS = 2_000

/** One turn's tokens, the Bridge's names; `input` includes the cached part. */
export interface LiveUsage {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
}

/** ACP's token counts by the protocol's names, as an agent's own store records them (`storeUsageSource`). */
export type AcpUsage = Partial<Record<'inputTokens' | 'outputTokens' | 'thoughtTokens' | 'cachedReadTokens' | 'cachedWriteTokens', number>>
const ACP_USAGE_KEYS = ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens'] as const

/**
 * Where an agent whose launch's `usage` is `session-store` records its token counts: the session's running
 * totals, read by the agent's session id. Undefined while the agent has recorded none.
 */
export type AcpUsageSource = (agentSessionId: string) => Promise<AcpUsage | undefined>

/**
 * How an agent's session carries a profile beyond its MCP servers, where its row does not say yet: its model
 * and reasoning effort as ACP config options, and its prompt as `session/new` `_meta` fields (Grok).
 */
export interface AcpSessionControls {
  models?: boolean
  prompt?: { replace?: string; append?: string }
}

/** What a session opens with: `_meta` for `session/new`, then each config option, in order. */
export interface AcpSessionSetup {
  meta?: Record<string, unknown>
  config: Array<{ id: string; value: string }>
}

/** The usage row for a launch's `usage` slot, from harness-sessions; null where ACP carries none. */
function usageRowFor(launch: AcpLaunch): UsageRow | null {
  const rows = USAGE_ROWS as Readonly<Record<string, UsageRow>>
  switch (launch.usage) {
    case 'prompt-result': return rows[launch.cumulativeUsage ? 'acp-prompt-result-cumulative' : 'acp-prompt-result'] ?? null
    case 'prompt-result-meta': return rows['acp-prompt-meta'] ?? null
    case 'chunk-meta': return rows['acp-chunk-meta'] ?? null
    default: return null
  }
}

/** A driver usage record put back in the frame its usage row reads. */
function usageCarrier(launch: AcpLaunch, record: unknown): unknown {
  if (launch.usage === 'chunk-meta') return { update: { sessionUpdate: 'agent_message_chunk', _meta: { usage: record } } }
  // The driver hands over the whole prompt result for a launch whose usage rides its `_meta`.
  if (launch.usage === 'prompt-result-meta') return record
  return { stopReason: 'end_turn', usage: record }
}

function addUsage(total: LiveUsage | undefined, next: LiveUsage): LiveUsage {
  const sum: LiveUsage = { ...total }
  for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const) {
    if (next[key] !== undefined) sum[key] = (sum[key] ?? 0) + next[key]!
  }
  return sum
}

/** One usage record added to a turn's total, through its row. Counters it cannot read leave the record unreported. */
export function readUsage(row: UsageRow, record: unknown, state: UsageState, total: LiveUsage | undefined): LiveUsage | undefined {
  try {
    const { usage } = decodeUsage(row, record, state)
    if (!usage) return total
    return addUsage(total, {
      ...(usage.input !== null ? { input: usage.input } : {}),
      ...(usage.output !== null ? { output: usage.output } : {}),
      ...(usage.reasoning !== null ? { reasoning: usage.reasoning } : {}),
      ...(usage.cacheRead !== null ? { cacheRead: usage.cacheRead } : {}),
      ...(usage.cacheWrite !== null ? { cacheWrite: usage.cacheWrite } : {}),
    })
  } catch (error) {
    if (error instanceof UsageDecodeError) return total
    throw error
  }
}

function counted(usage: LiveUsage | undefined): LiveUsage | undefined {
  return usage && Object.values(usage).some((count) => count !== undefined && count > 0) ? usage : undefined
}

/** Totals from an agent's store as the Bridge's names. */
function storeUsage(counts: AcpUsage): LiveUsage {
  return {
    ...(counts.inputTokens !== undefined ? { input: counts.inputTokens } : {}),
    ...(counts.outputTokens !== undefined ? { output: counts.outputTokens } : {}),
    ...(counts.thoughtTokens !== undefined ? { reasoning: counts.thoughtTokens } : {}),
    ...(counts.cachedReadTokens !== undefined ? { cacheRead: counts.cachedReadTokens } : {}),
    ...(counts.cachedWriteTokens !== undefined ? { cacheWrite: counts.cachedWriteTokens } : {}),
  }
}

/**
 * The tokens a session used since `before`, from its usage source. An agent writes its totals as it ends a
 * turn, so this polls until they move; totals that never move leave the turn's usage unreported.
 */
async function usageSince(source: AcpUsageSource, agentSessionId: string, before: AcpUsage):
  Promise<{ totals: AcpUsage; delta: AcpUsage } | undefined> {
  const deadline = Date.now() + USAGE_SETTLE_MS
  for (;;) {
    const totals = await source(agentSessionId).catch(() => undefined)
    if (totals && ACP_USAGE_KEYS.some((key) => (totals[key] ?? 0) !== (before[key] ?? 0))) {
      const delta: AcpUsage = {}
      for (const key of ACP_USAGE_KEYS) if (totals[key] !== undefined) delta[key] = Math.max(0, totals[key]! - (before[key] ?? 0))
      return { totals, delta }
    }
    if (Date.now() >= deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * An ACP failure as the agent sent it: a JSON-RPC error's code, message and data (where an agent names its own
 * failure, such as `storage_unavailable`), through the client's wrapping errors.
 */
function acpErrorDetail(error: unknown): string {
  const rpc = rpcAnswer(error)
  if (rpc) return JSON.stringify({ code: rpc.code, message: rpc.message, data: rpc.data })
  return error instanceof Error ? error.message : String(error)
}

/** The JSON-RPC error the agent answered a request with, or null when it did not answer (a timeout, a lost wire). */
function rpcAnswer(error: unknown): (Error & { code: number; data?: unknown }) | null {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (typeof (current as { code?: unknown }).code === 'number') return current as Error & { code: number }
    current = current.cause
  }
  return null
}

/**
 * OpenCode's events, each text or reasoning delta joined with the deltas of its kind queued right behind it.
 *
 * Each delta becomes a canonical event that carries the part's whole text, and the Bridge checks and stores that
 * text per event, so an event costs more as the part grows. A turn that reasons at length outruns it: one 145,738
 * character part (Tangle Sandbox, 2026-12-15) cost about 33 ms an event against OpenCode's 10 to 25 ms a delta. The
 * driver's events are read as they arrive and deltas queue only while the Bridge is behind, so joining them keeps it
 * level with OpenCode and costs a turn that keeps up nothing: a run of one kind is one part to every turn reader,
 * and the joined delta is what the separate ones would have appended.
 */
async function* joinQueuedDeltas(source: AsyncIterable<WireEvent>): AsyncIterable<WireEvent> {
  const events = source[Symbol.asyncIterator]()
  const queue: WireEvent[] = []
  // Written by the reader below, which runs ahead of this generator's consumer.
  const pump: { ended: { error?: unknown } | null; wake: (() => void) | null; stopped: boolean } = { ended: null, wake: null, stopped: false }
  void (async () => {
    try {
      for (let next = await events.next(); !next.done && !pump.stopped; next = await events.next()) { queue.push(next.value); pump.wake?.() }
      pump.ended = {}
    } catch (error) {
      pump.ended = { error }
    }
    pump.wake?.()
  })()
  try {
    for (;;) {
      const first = queue.shift()
      if (!first) {
        const ended = pump.ended
        if (ended) { if ('error' in ended) throw ended.error; return }
        await new Promise<void>((resolve) => { pump.wake = resolve })
        pump.wake = null
        continue
      }
      if (first.kind !== 'text' && first.kind !== 'reasoning') { yield first; continue }
      let delta = first.delta
      while (queue[0]?.kind === first.kind) delta += (queue.shift() as typeof first).delta
      yield delta === first.delta ? first : { ...first, delta }
    }
  } finally {
    pump.stopped = true
    if (!pump.ended) void events.return?.()?.catch(() => {})
  }
}

/** The longest line the Bridge holds to read beside the driver (a tool result can be large). */
const WIRE_LINE_MAX = 64 * 1024 * 1024
/** The Codex notifications that can name a subagent, a command, a plan or the model that answered: the rest of its stream is not parsed twice. */
const CODEX_READ_LINE = /"model\/rerouted"|subAgentActivity|collabAgentToolCall|"type":"commandExecution"|"turn\/(?:started|completed)"|"type":"plan"|"reasoningEffort"/u

/** The spawned process's stdio as the drivers' transport; the Bridge's executor stops it. */
function stdioTransport(spawned: SpawnResult, stop: () => void, pipes = true): Extract<Transport, { kind: 'stdio' }> {
  const { child } = spawned
  if (pipes && (!child.stdin || !child.stdout || !child.stderr)) throw new Error('the process has no stdio pipes')
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode })
    else child.once('close', (code, signal) => resolve({ code, signal }))
  })
  return { kind: 'stdio', stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, exited, kill: () => stop() }
}

export interface OpenNativeSessionOptions {
  /** Backend name, used in errors. */
  name: string
  capabilities: AgentEnvironmentCapabilities
  cwd: string
  /**
   * The turn's MCP servers in the wire's shape: ACP's `session/new` servers, or, on a wire that takes them when its
   * session opens (Droid), the shared client's `SessionMcpServer`s.
   */
  mcpServers: ReadonlyArray<Record<string, unknown>>
  /** The first turn's resolved controls, for a wire that takes its settings when its session opens (Droid). */
  calls?: SessionStart['calls']
  /** An agent session id to continue; null opens a new one. */
  resumeSessionId: string | null
  /** The one turn `resumeSessionId` had was stopped, so an ACP agent that never saved it is given a new session. */
  resumeMayBeUnsaved?: boolean
  setup?: AcpSessionSetup
  /** The agent's own record of its token counts, for a launch whose `usage` is `session-store`. */
  usageSource?: AcpUsageSource
  /** How the Bridge turns a turn's text into the blocks it sends (Kimi's slash-neutral blocks); default one text block. */
  promptBlocks?: (prompt: string) => ContentBlock[]
  /** Session calls the Bridge makes once the session is open, before its first prompt (Kimi's model and permission mode). */
  afterOpen?: (live: AcpSession) => Promise<void>
  /** The usage row of a non-ACP launch: the harness row's `events.usage`, which reads the wire's own records. */
  usageRow?: UsageRow | null
  /** Where an HTTP wire's server listens (exo-serve; OpenCode on a Unix socket); a stdio wire speaks on the spawned process's pipes. */
  http?: { baseUrl: string; authorization?: string; socketPath?: string }
  /** Native permission rules a new session is created with, on a wire that fixes them then (OpenCode). */
  permission?: readonly PermissionRule[]
  /**
   * The turn control that runs a `toolChoice: 'none'` turn with no tools (OpenCode's text-only agent), or the
   * reason the launch cannot; without it the wire has no such turn and the choice is not applied.
   */
  toolChoiceNone?: { method: string; params: unknown } | BackendError
  /** Open by forking `resumeSessionId` instead of continuing it. */
  fork?: boolean
  /** What each turn's prompt carries beside its text (OpenCode's output schema). */
  turnControls?: Array<{ method: string; params: unknown }>
  /** Wire settings applied once the session is open, before its first prompt (a non-ACP wire's model and effort); a later `set` replaces them. */
  controls?: Array<{ control: NativeSessionControl; value: string }>
  /** The digest of the output schema the session was launched with; a turn's end must carry a value for it. */
  outputSchemaDigest?: string
  /**
   * Requests the CLI makes that its driver does not raise (Codex's MCP tool-call approval, an elicitation). Each
   * one `when` matches is raised in the running turn as a permission and answered with `answer(allowed)`; any
   * other is declined at once.
   */
  serverRequests?: ServerRequest[]
  /** Bound on every request except a prompt. */
  requestTimeoutMs: number
  cleanup: () => void | Promise<void>
  /** The part of the child's stderr an error may relay (Codex's, without its telemetry lines); default all of it. */
  publicStderr?: (buffer: BoundedDiagnosticBuffer) => string
  /** The part of a driver's failure message an error may relay, before redaction (Codex's, without its telemetry lines). */
  publicText?: (text: string) => string
}

/** A CLI request the Bridge raises as a permission (see {@link OpenNativeSessionOptions.serverRequests}). */
export interface ServerRequest {
  method: string
  when: (params: Record<string, unknown>) => boolean
  /** What the permission shows: the tool and its input. */
  payload: (params: Record<string, unknown>) => { toolName: string; input: unknown }
  answer: (allowed: boolean) => unknown
}

/** Open `launch` with its shared driver. */
function openDriver(launch: Exclude<NativeLaunch, AcpLaunch>, transport: Transport, start: SessionStart,
  session: { meta: Record<string, unknown>; configOptions: Array<{ id: string; value: string }> }): Promise<LiveSession> {
  const driver = (DRIVERS as Partial<Record<string, WireDriver>>)[launch.kind]
  if (!driver) throw new Error(`the Bridge has no ${launch.kind} session driver`)
  return driver.open(launch, transport, start, session)
}

/**
 * Open a live session on `launch` over the process the Bridge spawned, and wrap it as a `NativeSession`. On
 * failure the process is stopped and its cleanup has run.
 */
export async function openNativeSession(launch: NativeLaunch, spawned: SpawnResult, options: OpenNativeSessionOptions, signal?: AbortSignal):
  Promise<LiveNativeSession> {
  const native = new LiveNativeSession(launch, spawned, options)
  try {
    await native.start(signal)
  } catch (error) {
    await native.close().catch(() => {})
    throw error
  }
  return native
}

type TurnMode = NonNullable<NativeTurnOptions['permissionMode']>

interface TurnState {
  settled: boolean
  /** Replies owed for steers sent as an agent command: the next chunks without a `messageId` are those replies. */
  receipts: number
  /** Receipts of steers the agent took, yielded before the turn's next event. */
  steered: Array<{ type: 'steer'; operationId?: string; state: 'queued' | 'applied' }>
}

export class LiveNativeSession implements NativeSession {
  readonly capabilities: AgentEnvironmentCapabilities
  readonly outputSchemaDigest?: string
  private readonly life: NativeChild
  private readonly transport: Transport
  private connection: AcpConnection | null = null
  private live: LiveSession | null = null
  private turnState: TurnState | null = null
  /** The session control running between turns, if any: a turn does not start on the wire until it ends. */
  private controlling: string | null = null
  /** Turns the agent ended, with an answer or an error. */
  private endedTurns = 0
  /** A turn was sent and the agent has not ended it, so what its session holds is not known. */
  private turnOpen = false
  /** The agent said or did something in this session: its store then holds the turn that asked for it. */
  private answered = false
  /** The newest native message id a turn reported (OpenCode's), its context boundary. */
  private nativeMessageId: string | null = null
  /** Claude's stream as the Bridge reads it beside the driver, which drops what Claude writes between turns. */
  private readonly claudeWire = { lastUuid: null as string | null, selfTurn: false, unreadable: 0, mode: null as string | null }
  /** The permission mode a plan turn replaced in Claude, which the next ordinary turn returns to. */
  private modeBeforePlan: string | null = null
  /** Codex's thread as a change of its collaboration mode names it, and the plan its last planning turn ended with. */
  private readonly codexThread = { mode: 'default' as TurnMode, model: null as string | null, effort: null as string | null,
    plan: null as { id: string; text: string } | null }
  /** Questions and plans waiting on their answer, by interaction id, with what the runner asked. */
  private readonly dialogs = new Map<string, { ask: 'question' | 'plan'; payload: Record<string, unknown> }>()
  /** Takes the decision on the plan a Codex turn is held open for. */
  private decidePlan: ((response: Record<string, unknown>) => void) | null = null
  /** The end of the runner's output that no newline has closed yet, for `readWire`. */
  private wireLine = ''
  /** The runner's subagents. One can outlive the turn that started it, so they belong to the session. */
  private readonly claudeChildren = new ClaudeChildTasks()
  private readonly codexChildren = new CodexChildTasks()
  /** Codex's commands that have started and not ended; one left in the background outlives its turn. */
  private readonly codexCommands = new Set<string>()
  /** The running turn's models as Codex reports them: a reroute on its stream, the requested one confirmed on its log. */
  private readonly codexModels = { named: [] as string[], confirmed: new CodexServedModels(), turns: new Set<string>() }
  /** Subagent updates read since the last frame, yielded before the turn's next event; between turns they wait. */
  private readonly childUpdates: ChildTaskUpdate[] = []
  /** The update just read was a steer command's reply, not model text. */
  private receipt = false
  private readonly usageRow: UsageRow | null
  private readonly usage: UsageState = usageState()
  /** What the running Claude turn's `result` records count. A steered turn writes more than one. */
  private claudeUsage: LiveUsage | undefined
  /** The usage source's totals after the last turn, for a launch whose `usage` is `session-store`. */
  private storeTotals: AcpUsage | null = null
  private abortInFlight: Promise<void> | null = null
  /** Where the running turn takes a raised server request; null between turns. */
  private sideSink: ((event: WireEvent) => void) | null = null
  /** Raised server requests waiting on their answer, by interaction id. */
  private readonly sideAsks = new Map<string, (allowed: boolean) => void>()

  constructor(private readonly launch: NativeLaunch, spawned: SpawnResult, private readonly options: OpenNativeSessionOptions) {
    this.capabilities = options.capabilities
    if (options.outputSchemaDigest !== undefined) this.outputSchemaDigest = options.outputSchemaDigest
    if (launch.kind === 'acp' && launch.usage === 'session-store' && !options.usageSource) {
      throw new Error(`${options.name} reports its usage in its session store, and the Bridge has no reader for it`)
    }
    this.usageRow = launch.kind === 'acp' ? usageRowFor(launch) : options.usageRow ?? null
    this.life = new NativeChild(spawned, {
      names: { process: `${options.name} ${launch.kind}`, session: `${options.name} native session` },
      onStdout: launch.kind === 'claude-stream' || launch.kind === 'codex-app-server' ? (chunk) => this.readWire(chunk) : () => {},
      onEnd: () => { this.connection?.close() },
      cleanup: options.cleanup,
      ...(options.publicStderr ? { publicStderr: options.publicStderr } : {}),
    })
    if (launch.kind === 'codex-app-server') this.life.child.stderr?.on('data', (chunk) => this.codexModels.confirmed.append(String(chunk)))
    const stop = (): void => { void this.life.terminate().catch(() => {}) }
    const stdio = stdioTransport(spawned, stop, !options.http)
    this.transport = options.http ? { kind: 'http', ...options.http, exited: stdio.exited, kill: stop } : stdio
  }

  providerSessionId(): string | null { return this.live?.nativeSessionId ?? null }
  /** Only a fully consumed turn can name its committed native message boundary. */
  get capturedMessageId(): string | null { return this.turnState ? null : this.nativeMessageId }
  /** The wire this session speaks. */
  get wire(): NativeLaunch['kind'] { return this.launch.kind }
  /** A wire that reports what became of each steer in the turn itself (OpenCode). */
  private get reportsSteers(): boolean { return this.launch.kind === 'opencode-http' }
  isClosed(): boolean { return this.life.closed }
  lastTurnEnded(): boolean { return this.revision() !== null }
  /** Whether a subagent, not the run's own agent, made this tool call. */
  madeByChild(toolCallId: string): boolean { return this.claudeChildren.madeCall(toolCallId) }
  hasHistory(): boolean { return this.answered && !!this.live?.nativeSessionId }
  working(): boolean {
    return this.turnState !== null || this.turnOpen || this.controlling !== null || this.claudeWire.selfTurn
      || this.claudeChildren.running || this.codexChildren.running || this.codexCommands.size > 0
  }
  onClose(listener: (reason: Error) => void): () => void { return this.life.onClose(listener) }
  whenClosed(): Promise<void> { return this.life.whenClosed() }
  leftBehind(): boolean { return this.life.leftBehind() }

  /** Initialize the agent, then open the session: continue the given one, or create one with its setup. */
  async start(signal?: AbortSignal): Promise<void> {
    const { name, cwd, mcpServers, resumeSessionId, setup, requestTimeoutMs } = this.options
    const opened: SessionStart = resumeSessionId ? { mode: this.options.fork ? 'fork' : 'resume', cwd, nativeSessionId: resumeSessionId }
      : { mode: 'new', cwd, ...(this.options.permission ? { permission: this.options.permission } : {}) }
    const start: SessionStart = this.launch.kind === 'acp' ? opened : {
      ...opened,
      ...(mcpServers.length > 0 ? { mcpServers: mcpServers as unknown as NonNullable<SessionStart['mcpServers']> } : {}),
      ...(this.options.calls?.length ? { calls: this.options.calls } : {}),
    }
    // ACP's `_meta` belongs to `session/new` only; another wire's settings apply to a continued session too (Codex's thread).
    const session = (resumed: boolean) => ({ meta: resumed && this.launch.kind === 'acp' ? {} : { ...setup?.meta }, configOptions: [...(setup?.config ?? [])] })
    const launch = this.launch
    const opening = launch.kind !== 'acp' ? openDriver(launch, this.transport, start, session(!!resumeSessionId)) : (async () => {
      const connection = this.connection = await connectAcp(this.transport, { timeoutMs: requestTimeoutMs })
      const open = (from: SessionStart, resumed: boolean) => connection.open(launch, from, session(resumed),
        {
          mcpServers: mcpServers as unknown as AcpMcpServer[],
          onUpdate: (frame) => {
            const update = frame.update as Record<string, unknown> | undefined
            const state = this.turnState
            this.receipt = !!state && state.receipts > 0 && update?.sessionUpdate === 'agent_message_chunk' && update.messageId === undefined
            if (this.receipt && state) state.receipts -= 1
          },
        })
      try { return await open(start, !!resumeSessionId) } catch (error) {
        // The agent answered that it does not hold the session.
        if (!resumeSessionId || !this.options.resumeMayBeUnsaved || !rpcAnswer(error)) throw error
        return await open({ mode: 'new', cwd }, false)
      }
    })()
    const aborted = new Promise<never>((_, reject) => {
      const fail = (): void => reject(new BackendError(`${name} acp session start was cancelled`, 'aborted'))
      if (signal?.aborted) fail()
      else signal?.addEventListener('abort', fail, { once: true })
    })
    aborted.catch(() => {})
    try {
      const live = await Promise.race([opening, aborted])
      this.live = live
      this.routeServerRequests(live)
      if (this.options.afterOpen) await Promise.race([this.options.afterOpen(live as AcpSession), aborted])
      for (const { control, value } of this.options.controls ?? []) {
        await Promise.race([live.set(control, value), aborted])
        this.recordSet(control, value)
      }
    } catch (error) {
      if (error instanceof BackendError) throw error
      const detail = acpErrorDetail(error)
      // A config option or model the agent refused is the request's, and no prompt was sent. Codex only keeps its
      // model for the next turn, so whatever failed here is not the model's doing.
      const controls = launch.kind === 'codex-app-server' ? [] : this.options.controls ?? []
      const asked = [...(setup?.config.map(({ id, value }) => `${id} ${JSON.stringify(value)}`) ?? []),
        ...controls.map(({ control, value }) => `${control} ${JSON.stringify(value)}`)].join(', ') || 'session setup'
      if (error instanceof UnsupportedOnWire || error instanceof ControlRefusedOnWire
        || ((setup?.config.length || this.options.afterOpen || controls.length) && /config|option|model|mode|effort/iu.test(detail))) {
        throw new BackendError(`${name} refused the session's ${asked}: ${this.publicDetail(detail)}`,
          'not_configured', undefined, { providerDispatch: 'not_started' })
      }
      throw new BackendError(`${name} ${launch.kind} could not open its session: ${this.publicDetail(detail)}${this.stderrTail()}`, 'upstream')
    }
  }

  /**
   * The end of the child's stderr as an error may carry it to the caller: the part the backend makes public, its
   * credential shapes removed (`redactedStderrTail`). Raw stderr never reaches an error.
   */
  private stderrTail(): string {
    const tail = redactedStderrTail(this.options.publicStderr?.(this.life.stderr) ?? this.life.stderr.render(), 300)
    return tail ? ` (${tail})` : ''
  }

  /** A driver's failure message as an error may carry it: the shared drivers put raw stderr into their own messages. */
  private publicDetail(text: string, maxChars = 300): string {
    return publicErrorText(this.options.publicText?.(text) ?? text, maxChars)
  }

  async *turn(prompt: string, signal: AbortSignal, toolChoice?: 'none', options?: NativeTurnOptions): AsyncIterable<unknown> {
    const live = this.live
    if (this.life.closed || !live) throw new BackendError(`${this.options.name} native session is closed`, 'upstream')
    if (this.turnState) throw new BackendError(`${this.options.name} native session already has an active turn`, 'upstream')
    if (this.controlling) throw new BackendError(`${this.options.name} native session is running ${this.controlling}; the turn waits for it to end`, 'upstream')
    if (this.claudeWire.selfTurn) {
      // A prompt written now would be answered by the result of Claude's own turn, which the driver would read as this one's.
      throw new BackendError(`${this.options.name} is running a turn it started itself (a background task ended); the turn waits for it to end`,
        'upstream', undefined, { providerDispatch: 'not_started' })
    }
    const textOnly = toolChoice === 'none' ? this.options.toolChoiceNone : undefined
    if (textOnly instanceof BackendError) throw textOnly
    const turnControls = [...(this.options.turnControls ?? []), ...(textOnly ? [textOnly] : [])]
    const state: TurnState = { settled: false, receipts: 0, steered: [] }
    this.turnState = state
    this.codexModels.turns.clear()
    this.codexModels.named.length = 0
    if (this.launch.kind === 'claude-stream') {
      try {
        await this.enterClaudeMode(live, options?.permissionMode)
      } catch (error) {
        this.turnState = null
        throw new BackendError(`${this.options.name} did not change its permission mode: ${this.publicDetail(acpErrorDetail(error))}`,
          'upstream', undefined, { providerDispatch: 'not_started' })
      }
    }
    this.turnOpen = true
    const source = this.options.usageSource
    if (source && this.storeTotals === null) this.storeTotals = await source(live.nativeSessionId).catch(() => undefined) ?? {}
    this.claudeUsage = undefined
    let usage: LiveUsage | undefined
    let stop: Extract<WireEvent, { kind: 'stop' }> | undefined
    const onAbort = (): void => { void this.abort().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      try {
        // One prompt, except a Codex plan: its decision is Codex's next prompt inside the same turn.
        let next: { blocks: ContentBlock[]; mode: TurnMode } | null = { blocks: await this.blocks(prompt, options), mode: options?.permissionMode ?? 'default' }
        while (next) {
          const { blocks, mode }: { blocks: ContentBlock[]; mode: TurnMode } = next
          next = null
          stop = undefined
          this.codexThread.plan = null
          const events = live.prompt({ blocks, turnControls: [...turnControls, ...this.collaboration(mode)] }, signal)
          for await (const event of this.withServerRequests(this.launch.kind === 'opencode-http' ? joinQueuedDeltas(events) : events)) {
            yield* state.steered.splice(0)
            yield* this.sideFrames()
            if (event.kind === 'text' && this.receipt) { yield { type: 'steer.receipt', text: event.delta }; continue }
            if (event.kind === 'steer') {
              yield { type: 'steer', ...(event.operationId ? { operationId: event.operationId } : {}), state: event.state }
              continue
            }
            if (event.kind === 'usage') {
              // Claude's driver hands over each response's opening count; the turn's own total is on its results.
              if (this.launch.kind !== 'claude-stream') usage = this.decode(event.record, usage)
              // These records are each one model call's own, which the turn reader reads: who answered, and OpenCode's receipt.
              if (CALL_RECORD_WIRES.has(this.launch.kind)) yield { type: LIVE_WIRE_EVENT, event }
              continue
            }
            if (event.kind === 'stop') { stop = event; continue }
            // Its notes about starting a prompt are not an answer: a session cancelled there may have nothing to reopen.
            this.answered ||= event.kind === 'text' || event.kind === 'reasoning' || event.kind === 'tool' || event.kind === 'interaction'
            yield { type: LIVE_WIRE_EVENT, event: this.dialog(event) }
          }
          const plan = this.codexThread.plan as { id: string; text: string } | null
          if (plan && this.codexThread.mode === 'plan' && stop?.reason === 'end') next = yield* this.holdForPlan(plan, signal)
        }
        this.turnOpen = false
      } catch (error) {
        if (signal.aborted || this.life.closed) throw error
        // An error the agent answered with ends the turn; after a timeout or a lost wire it may still run.
        this.turnOpen = rpcAnswer(error) === null
        stop = { kind: 'stop', reason: 'error', error: acpErrorDetail(error) }
      }
      if (source && stop?.reason !== 'error') {
        const seen = await usageSince(source, live.nativeSessionId, this.storeTotals ?? {})
        if (seen) { usage = storeUsage(seen.delta); this.storeTotals = seen.totals }
      }
      if (this.launch.kind === 'claude-stream') usage = this.claudeUsage
      this.codexModels.named.push(...this.codexModels.confirmed.take(live.nativeSessionId, this.codexModels.turns))
      yield* state.steered.splice(0)
      yield* this.sideFrames()
      state.settled = true
      if (!this.turnOpen) this.endedTurns += 1
      const opencode = this.launch.kind === 'opencode-http'
      if (opencode && typeof stop?.native?.messageID === 'string') this.nativeMessageId = stop.native.messageID
      // A turn cut short that names no message may have written one: the earlier id is no longer the newest.
      else if (stop?.reason === 'error' || stop?.reason === 'cancelled') this.nativeMessageId = null
      yield {
        type: LIVE_TURN_SETTLED,
        stopReason: stop?.reason ?? 'end',
        ...(counted(usage) ? { usage } : {}),
        // The structured value a schema-bound turn ends with (Claude's `result.structured_output`, OpenCode's `structured`).
        ...(this.outputSchemaDigest !== undefined && stop?.native ? { structured: stop.native.structured_output ?? stop.native.structured } : {}),
        ...(stop?.reason === 'error' ? { error: this.publicDetail(stop.error ?? 'the agent failed the turn', 1_000) } : {}),
        // OpenCode's own record of the turn's end: its typed failure, for the turn reader.
        ...(opencode && stop?.native ? { native: stop.native } : {}),
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.turnState === state) this.turnState = null
      this.receipt = false
      this.dialogs.clear()
    }
  }

  /**
   * Plan mode is asked per turn. A plan turn remembers the mode it replaced and the next ordinary turn returns to it,
   * unless Claude already left plan mode itself, which an approved plan does.
   */
  private async enterClaudeMode(live: LiveSession, asked: TurnMode | undefined): Promise<void> {
    const planning = this.claudeWire.mode === 'plan'
    if (asked === 'plan' ? planning : !planning || this.modeBeforePlan === null) {
      if (asked !== 'plan') this.modeBeforePlan = null
      return
    }
    const mode = asked === 'plan' ? 'plan' : this.modeBeforePlan ?? 'default'
    // Read first: Claude reports its new mode on the stream before the request is seen to be answered.
    const replaced = this.claudeWire.mode ?? 'default'
    await live.set('mode', mode)
    this.modeBeforePlan = asked === 'plan' ? replaced : null
    this.claudeWire.mode = mode
  }

  /**
   * The mode parameter of a Codex turn. Codex keeps a thread's mode until a turn names another, so a turn names it
   * only when it differs from the thread's: a thread never asked to plan never sends the parameter.
   */
  private collaboration(mode: TurnMode): Array<{ method: string; params: unknown }> {
    const thread = this.codexThread
    if (this.launch.kind !== 'codex-app-server' || mode === thread.mode) return []
    if (!thread.model) throw new BackendError(`${this.options.name} did not name the thread model, which a change of collaboration mode needs`, 'upstream')
    thread.mode = mode
    return [{ method: 'turn/start', params: { collaborationMode: { mode,
      settings: { model: thread.model, reasoning_effort: thread.effort, developer_instructions: null } } } }]
  }

  /**
   * The planning turn is over and Codex waits for nothing, so the Bridge asks for the decision itself and then acts as
   * Codex's own terminal does: an approved plan is implemented by a turn outside plan mode, feedback is the next
   * planning turn, and a refusal without feedback ends the turn with the thread still planning.
   */
  private async *holdForPlan(plan: { id: string; text: string }, signal: AbortSignal):
    AsyncGenerator<unknown, { blocks: ContentBlock[]; mode: TurnMode } | null> {
    let release = (): void => {}
    const decided = new Promise<Record<string, unknown> | null>((resolve) => {
      this.decidePlan = resolve
      release = () => resolve(null)
    })
    signal.addEventListener('abort', release, { once: true })
    const unsubscribe = this.life.onClose(release)
    if (signal.aborted) release()
    try {
      yield { type: LIVE_WIRE_EVENT, event: this.dialog({ kind: 'interaction', id: `plan:${plan.id}`, ask: 'plan', payload: {
        kind: 'plan', title: "Codex's plan is ready", body: plan.text.trim().slice(0, 16_000) } }) }
      const response = await decided
      if (!response) throw new BackendError(`${this.options.name} stopped before its plan was decided`, signal.aborted ? 'aborted' : 'upstream')
      const { approved, feedback } = planDecision(response)
      if (approved) return { blocks: [{ type: 'text', text: CODEX_IMPLEMENT_PLAN }], mode: 'default' }
      return feedback ? { blocks: [{ type: 'text', text: feedback }], mode: 'plan' } : null
    } finally {
      this.decidePlan = null
      signal.removeEventListener('abort', release)
      unsubscribe()
    }
  }

  /**
   * A question or plan as the Bridge publishes it. Every plan takes the same answer, with the feedback a refusal hands
   * the model; Codex's driver passes its question on as Codex sent it, which has no form of its own.
   */
  private dialog(event: WireEvent): WireEvent {
    if (event.kind !== 'interaction' || (event.ask !== 'question' && event.ask !== 'plan')) return event
    const payload = (event.payload !== null && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
    this.dialogs.set(event.id, { ask: event.ask, payload })
    if (event.ask === 'plan') return { ...event, payload: { ...payload, answerSpec: PLAN_ANSWER_SPEC } }
    const form = this.launch.kind === 'codex-app-server' ? codexQuestionForm(payload) : null
    return form ? { ...event, payload: form } : event
  }

  /** The turn's text, and its images as the runner's own image input (base64 blocks the wire encodes). */
  private async blocks(prompt: string, options?: NativeTurnOptions): Promise<ContentBlock[]> {
    const text = this.options.promptBlocks?.(prompt) ?? [{ type: 'text' as const, text: prompt }]
    const images = await Promise.all((options?.images ?? []).map(async (image): Promise<ContentBlock> =>
      ({ type: 'image', mediaType: image.mediaType, data: (await readFile(image.path)).toString('base64') })))
    return [...text, ...images]
  }

  /** One usage record of the turn, through the launch's usage row. */
  private decode(record: unknown, total: LiveUsage | undefined): LiveUsage | undefined {
    if (!this.usageRow) return total
    // An ACP usage row reads a prompt result (`stopReason` beside `usage`); a non-ACP driver whose row names one
    // (Exo's) hands over the usage alone, so it rides the frame the row reads.
    const carried = this.launch.kind === 'acp' ? usageCarrier(this.launch, record)
      : this.usageRow.wire === 'acp-usage' && record !== null && typeof record === 'object' && !('stopReason' in record)
        ? { stopReason: 'end_turn', ...record } : record
    return readUsage(this.usageRow, carried, this.usage, total)
  }

  /**
   * Deliver input to the running turn by the launch's `steer`: an agent command (hermes's `/steer`, applied at
   * the agent's next safe point, receipt `queued`), a second prompt, or a cancel and a new prompt (receipt
   * `applied`). The receipt rides the turn as `{ type: 'steer', operationId, state }`.
   */
  async steer(prompt: string, operationId?: string): Promise<void> {
    const state = this.turnState
    const live = this.live
    if (this.life.closed || !live || !state || state.settled) {
      throw new BackendError(`${this.options.name} native session has no running turn to steer`, 'upstream')
    }
    const command = this.launch.kind === 'acp' && typeof this.launch.steer === 'object' && 'command' in this.launch.steer
    if (command) state.receipts += 1
    try {
      const { applied } = await live.steer(await this.blocks(prompt), operationId ?? '')
      // A wire that reports each steer's outcome in the turn has nothing to report at admission.
      if (!state.settled && !this.reportsSteers) state.steered.push({ type: 'steer', ...(operationId ? { operationId } : {}), state: applied === 'queued' ? 'queued' : 'applied' })
    } catch (error) {
      if (command) state.receipts = Math.max(0, state.receipts - 1)
      throw new BackendError(`${this.options.name} ${this.launch.kind} did not take the steer: ${this.publicDetail(error instanceof Error ? error.message : String(error))}`, 'upstream')
    }
  }

  /** Serve the options' server requests on a driver that routes extra CLI requests (Codex's `route`). */
  private routeServerRequests(live: LiveSession): void {
    const requests = this.options.serverRequests ?? []
    const routable = live as LiveSession & { route?: (method: string, handler: (params: unknown) => Promise<unknown>) => unknown }
    if (requests.length === 0 || typeof routable.route !== 'function') return
    let asked = 0
    for (const request of requests) {
      routable.route(request.method, (raw) => new Promise<unknown>((resolve) => {
        const params = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
        const sink = this.sideSink
        if (!sink || !request.when(params)) { resolve(request.answer(false)); return }
        const id = `${request.method}:${++asked}`
        this.sideAsks.set(id, (allowed) => resolve(request.answer(allowed)))
        sink({ kind: 'interaction', id, ask: 'permission', payload: request.payload(params) })
      }))
    }
  }

  /**
   * The turn's driver events, with the server requests raised while it runs. The CLI sends nothing else while it
   * waits on one, so they are read beside the driver's stream; an unanswered one is declined when the turn ends.
   */
  private async *withServerRequests(events: AsyncIterable<WireEvent>): AsyncIterable<WireEvent> {
    if (!this.options.serverRequests?.length) { yield* events; return }
    const queue: WireEvent[] = []
    let wake: (() => void) | null = null
    let done = false
    let failure: { error: unknown } | null = null
    const notify = (): void => { wake?.(); wake = null }
    this.sideSink = (event) => { queue.push(event); notify() }
    void (async () => {
      try { for await (const event of events) { queue.push(event); notify() } }
      catch (error) { failure = { error } }
      finally { done = true; notify() }
    })()
    try {
      for (;;) {
        const next = queue.shift()
        if (next) { yield next; continue }
        if (done) {
          if (failure) throw (failure as { error: unknown }).error
          return
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      this.sideSink = null
      for (const [id, answer] of this.sideAsks) { this.sideAsks.delete(id); answer(false) }
    }
  }

  /**
   * Answer one pending interaction from its native response (native-turn.ts `nativeResponseFor`): a cancel, a
   * question's or plan's answers, a permission's chosen grant, or a confirmation.
   */
  async respondToNativeInteraction(id: string, response: Record<string, unknown>): Promise<void> {
    const live = this.live
    if (this.life.closed || !live) throw new BackendError(`${this.options.name} has no pending interaction with this id`, 'capability_denied')
    const grant = typeof response.value === 'string' ? response.value : undefined
    const side = this.sideAsks.get(id)
    if (side) {
      // A raised server request takes allow-once or a confirmation; anything else declines it.
      this.sideAsks.delete(id)
      side(grant === 'allow_once' || response.confirmed === true)
      return
    }
    const asked = this.dialogs.get(id)
    this.dialogs.delete(id)
    if (asked?.ask === 'plan' && this.decidePlan) return this.decidePlan(response)
    const feedback = typeof response.feedback === 'string' ? response.feedback : undefined
    // A refusal that carries the caller's reason declines with it (a plan sent back); a bare one cancels.
    const reply: InteractionResponse = asked && this.launch.kind === 'claude-stream' ? claudeDialogReply(id, asked.ask, response)
      : asked?.ask === 'question' && this.launch.kind === 'codex-app-server' && response.cancelled !== true
      ? { id, outcome: 'accepted', data: { answer: codexQuestionAnswers(asked.payload, (response.answers ?? {}) as Record<string, unknown>) } }
      : response.cancelled === true
      ? feedback !== undefined ? { id, outcome: 'declined', data: { feedback } } : { id, outcome: 'cancelled' }
      : response.answers && typeof response.answers === 'object' ? { id, outcome: 'accepted', data: response.answers as ReplyData }
      // ACP's answer has no session scope the Bridge offers: only allow-once accepts there, as before.
      : grant === 'allow_once' || (grant && SESSION_GRANTS.has(grant) && this.launch.kind !== 'acp') ? { id, outcome: 'accepted', data: { grant } }
      : response.confirmed === true ? { id, outcome: 'accepted' }
      : { id, outcome: 'declined' }
    try {
      await live.respond(id, reply)
    } catch (error) {
      throw new BackendError(`${this.options.name} has no pending interaction with this id`, 'capability_denied', error instanceof Error ? error : undefined)
    }
  }

  /** Fork the agent's session; the agent opens it from this one's history and this session is unchanged. */
  async fork(): Promise<{ nativeSessionId: string }> {
    return await this.control('fork', (live) => live.fork())
  }

  async compact(): Promise<void> {
    await this.control('compact', (live) => live.compact())
  }

  async set(control: NativeSessionControl, value: string): Promise<void> {
    await this.control(`set ${control}`, (live) => live.set(control, value))
    this.recordSet(control, value)
  }

  private recordSet(control: NativeSessionControl, value: string): void {
    if (control === 'mode') {
      this.claudeWire.mode = value
      this.modeBeforePlan = null
    } else this.codexThread[control] = value
  }

  /**
   * One session control between turns. A member the wire cannot serve is refused with the wire's reason, and a
   * control the agent refused is the request's; neither reached a turn.
   */
  private async control<T>(name: string, call: (live: LiveSession) => Promise<T>): Promise<T> {
    const live = this.live
    if (this.life.closed || !live) throw new BackendError(`${this.options.name} native session is closed`, 'upstream')
    if (this.turnState) throw new BackendError(`${this.options.name} native session has a running turn; ${name} waits for it to end`, 'upstream')
    if (this.controlling) throw new BackendError(`${this.options.name} native session is running ${this.controlling}; ${name} waits for it to end`, 'upstream')
    this.controlling = name
    try {
      return await call(live)
    } catch (error) {
      if (error instanceof UnsupportedOnWire) {
        throw new BackendError(`${this.options.name} cannot ${name} on its ${this.launch.kind} wire (${error.reason}): ${this.publicDetail(error.message)}`,
          'capability_denied', undefined, { providerDispatch: 'not_started' })
      }
      if (error instanceof ControlRefusedOnWire) {
        throw new BackendError(`${this.options.name} refused ${name}: ${this.publicDetail(error.message)}`, 'not_configured', undefined, { providerDispatch: 'not_started' })
      }
      throw new BackendError(`${this.options.name} ${name} failed: ${this.publicDetail(acpErrorDetail(error))}${this.stderrTail()}`, 'upstream')
    } finally {
      this.controlling = null
    }
  }

  async commands(): Promise<NativeRunnerCommand[]> {
    if (!this.live) return []
    return (await this.live.commands()).map((command) => ({
      name: command.name,
      ...(command.description ? { description: command.description } : {}),
      source: command.source === 'plugin' ? 'plugin' : 'builtin',
    }))
  }

  /** Ask the agent to cancel the running prompt, then stop the process. */
  async abort(): Promise<void> {
    if (this.life.closed) return this.life.startCleanup()
    this.abortInFlight ??= (async () => {
      try {
        const live = this.live
        if (live && this.turnState && !this.turnState.settled) {
          await Promise.race([live.cancel().catch(() => {}), new Promise((resolve) => { const timer = setTimeout(resolve, CANCEL_GRACE_MS); timer.unref?.() })])
        }
      } finally {
        this.connection?.close()
        await this.life.terminate().catch(() => {})
        this.life.end(new Error(`${this.options.name} native session aborted`))
        try { await this.life.startCleanup() } finally { this.abortInFlight = null }
      }
    })()
    return this.abortInFlight
  }

  /**
   * End the running turn from the Bridge's side and keep the process: the wire cancels its prompt, and the turn
   * settles with the failure the Bridge recorded. A wire that does not answer is stopped instead.
   */
  async interruptTurn(): Promise<void> {
    if (this.life.closed || !this.live || !this.turnState) return
    try {
      await this.live.cancel()
    } catch {
      await this.abort()
    }
  }

  /** What was read beside the driver since the last frame: subagents' updates and Codex's reported models. */
  private sideFrames(): unknown[] {
    return [...this.childUpdates.splice(0).map((task) => ({ type: LIVE_CHILD_TASK, task })),
      ...this.codexModels.named.splice(0).map((model) => ({ type: LIVE_SERVED_MODEL, model }))]
  }

  /** Claude's and Codex's lines, read beside the driver for what it does not carry. */
  private readWire(chunk: string): void {
    this.wireLine += chunk
    if (this.wireLine.length > WIRE_LINE_MAX && !this.wireLine.includes('\n')) {
      this.wireLine = ''
      if (this.launch.kind === 'claude-stream') {
        // A line too long to hold: the boundary still moves, to a value no earlier proof carries.
        this.claudeWire.unreadable += 1
        this.claudeWire.lastUuid = `unread-${this.claudeWire.unreadable}`
      }
      return
    }
    let end: number
    while ((end = this.wireLine.indexOf('\n')) >= 0) {
      const text = this.wireLine.slice(0, end)
      this.wireLine = this.wireLine.slice(end + 1)
      if (this.launch.kind === 'codex-app-server' && !CODEX_READ_LINE.test(text)) continue
      let record: unknown
      try { record = JSON.parse(text) } catch { continue }
      if (!record || typeof record !== 'object') continue
      if (this.launch.kind === 'claude-stream') this.readClaudeRecord(record as Record<string, unknown>)
      else this.readCodexRecord(record as Record<string, unknown>)
    }
  }

  /**
   * The last message id Claude wrote, including the turns it starts itself after a background task ends, which the
   * driver drops between the Bridge's turns. A message between turns opens such a turn, and its result closes it.
   */
  private readClaudeRecord(record: Record<string, unknown>): void {
    const wire = this.claudeWire
    const child = this.claudeChildren.read(record)
    if (child) this.childUpdates.push(child)
    const { type, uuid } = record
    if (type === 'system' && typeof record.permissionMode === 'string') wire.mode = record.permissionMode
    if (type === 'result' && this.turnState) this.claudeUsage = this.decode(record, this.claudeUsage)
    if (type !== 'assistant' && type !== 'user' && type !== 'result') return
    if (typeof uuid === 'string' && uuid) wire.lastUuid = uuid
    else if (type !== 'result') wire.lastUuid = `unnamed-${(wire.unreadable += 1)}`
    if (!this.turnState) wire.selfTurn = type !== 'result'
  }

  private readCodexRecord({ method, params, result }: Record<string, unknown>): void {
    // The answer that opens the thread names its model and effort. Once it is open, an answer with a thread is a
    // fork's, whose model and effort are not this thread's.
    if (result !== null && typeof result === 'object') {
      const { thread: opened, model, reasoningEffort } = result as Record<string, unknown>
      if (!this.live && opened && typeof model === 'string') Object.assign(this.codexThread, { model, effort: typeof reasoningEffort === 'string' ? reasoningEffort : null })
      return
    }
    const thread = this.live?.nativeSessionId
    if (!thread || typeof method !== 'string' || !params || typeof params !== 'object') return
    this.childUpdates.push(...this.codexChildren.read(method, params as Record<string, unknown>, thread))
    const { threadId, turnId, item, turn, toModel } = params as { threadId?: unknown; turnId?: unknown; item?: { type?: unknown; id?: unknown; text?: unknown }
      turn?: { id?: unknown }; toModel?: unknown }
    if (method === 'turn/started' && threadId === thread && typeof turn?.id === 'string') this.codexModels.turns.add(turn.id)
    // One that arrives after its turn ended is not the next turn's.
    if (method === 'model/rerouted' && threadId === thread && typeof turnId === 'string' && this.codexModels.turns.has(turnId)
      && typeof toModel === 'string' && toModel) this.codexModels.named.push(toModel)
    if (item?.type === 'commandExecution' && typeof item.id === 'string') {
      if (method === 'item/started') this.codexCommands.add(item.id)
      else if (method === 'item/completed') this.codexCommands.delete(item.id)
    }
    if (method === 'item/completed' && threadId === thread && item?.type === 'plan')
      this.codexThread.plan = { id: String(item.id), text: typeof item.text === 'string' ? item.text : '' }
  }

  /**
   * The agent session and its revision, read only between turns. Claude's revision is the last message id on its
   * stream, so a turn Claude started itself moves it; OpenCode's is its newest message id, which names the same
   * committed history whichever process continues it; another wire's is the turns the agent has ended in this process.
   * A turn the agent did not end leaves no boundary to read.
   */
  async contextBoundary(input: {
    runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: string
  }): Promise<NativeContextBoundaryProof | null> {
    const revision = this.revision()
    if (revision === null) return null
    return {
      ...input,
      requestDigest: input.requestDigest as `sha256:${string}`,
      boundary: { kind: 'revision', revision: revision.length <= 512 ? revision : `id:${canonicalCandidateDigest(revision).slice(7)}` },
      observedAt: new Date().toISOString(),
    }
  }

  private revision(): string | null {
    const sessionId = this.live?.nativeSessionId
    if (this.life.closed || this.turnState || this.turnOpen || this.claudeWire.selfTurn || !sessionId) return null
    const opencode = this.launch.kind === 'opencode-http'
    if (opencode ? !this.nativeMessageId : this.endedTurns === 0) return null
    const position = this.launch.kind === 'claude-stream' ? this.claudeWire.lastUuid ?? `turns-${this.endedTurns}` : this.endedTurns
    return opencode ? `opencode:${sessionId}:${this.nativeMessageId}` : `${this.launch.kind}:${sessionId}:${position}`
  }

  /**
   * Close the session, then end the process: a stdio agent's stdin ends so it exits on its own before what remains
   * is stopped; a service (an HTTP wire) has no stdin and is stopped.
   */
  async close(): Promise<void> {
    if (!this.life.closed) {
      await this.live?.close().catch(() => {})
      this.connection?.close()
      if (this.transport.kind === 'http') await this.life.terminate().catch(() => {})
      else await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_GRACE_MS)
        timer.unref?.()
        this.life.onClose(() => { clearTimeout(timer); resolve() })
        this.life.child.stdin?.end()
      })
    }
    this.life.end(new Error(`${this.options.name} native session closed`))
    await this.life.closing
  }
}

/**
 * The answer Claude's driver takes for a question or a plan. A refusal is a denial with its reason, which leaves the
 * model working; the driver's own cancel would also interrupt the turn.
 */
function claudeDialogReply(id: string, ask: 'question' | 'plan', response: Record<string, unknown>): InteractionResponse {
  const { approved, feedback } = planDecision(response)
  if (ask === 'plan' ? approved : response.cancelled !== true) return { id, outcome: 'accepted', data: (response.answers ?? {}) as ReplyData }
  return { id, outcome: 'declined', data: { message: ask === 'question' ? 'The user declined to answer.'
    : feedback || 'The user did not approve this plan. Keep planning, and ask before changing anything.' } }
}

/**
 * What a retained ACP session proves: continuation in one agent process, permission requests answered by the
 * turn's policy, and the profile surfaces ACP carries (MCP servers inline in `session/new`; the system prompt
 * and instructions only for an agent whose `session/new` takes them; no tool controls).
 */
export function acpNativeCapabilities(backend: string, controls: AcpSessionControls = {}, row?: HarnessRow,
  offered?: ReadonlyArray<'permission' | 'question' | 'plan'>): AgentEnvironmentCapabilities {
  const generic = genericCliBridgeCapabilities(backend)
  // The kinds the backend names; else, from a row, a question or plan whose cell is required or partial (an unproven or
  // unmeasured cell is no capability), and permission unless the row declares it unsupported or missing: on ACP it is
  // the protocol's own `session/request_permission`, which the session answers whenever the agent sends one, and a
  // kind left out of this document is one every turn denies. Without a row, ACP's permission alone.
  const offeredCell = (kind: 'permission' | 'question' | 'plan'): boolean => {
    const cell = row?.capabilities[kind]?.kind ?? 'missing'
    return kind === 'permission' ? !['unsupported', 'missing'].includes(cell) : cell === 'required' || cell === 'partial'
  }
  const kinds = offered ? [...offered] : row
    ? (['permission', 'question', 'plan'] as const).filter(offeredCell)
    : (['permission'] as const)
  return {
    ...generic,
    profile: {
      ...generic.profile,
      systemPrompt: { replace: !!controls.prompt?.replace, append: !!controls.prompt?.append },
      instructions: !!controls.prompt?.append,
      tools: false,
      permissions: false,
      subagents: false,
      resources: { files: false, instructions: false, tools: false, skills: false, agents: false, commands: false },
      modes: false,
    },
    sessions: { continue: true, list: true, messages: true },
    nativeContinuation: { atomicBoundary: true, requestIdempotency: true, admissionControl: true },
    // No kind offered is no interactions at all: absence is how the contract says a backend raises none.
    ...(kinds.length > 0 ? { interactions: { kinds: [...kinds], answerFieldTypes: kinds.some((kind) => kind === 'question') ? ['select', 'text'] : ['select'],
      responseScopes: ['interaction'], secretAnswers: false, concurrentRequests: false, replay: true, responseIdempotency: true } } : {}),
    workspace: { ...generic.workspace, read: true, write: true, exec: true, git: true },
  }
}

/**
 * An ACP agent's launch: its registry row's, with the caller route variables the row names (`product.envVars`:
 * API key, model, base URL) kept through the host sanitizer, as the Sandbox sets them on the process.
 */
export function rowAcpLaunch(harness: string): AcpLaunch {
  const row = (HARNESS_ROWS as Readonly<Record<string, HarnessRow>>)[harness]
  const launch = row?.wires.find((wire): wire is AcpLaunch => wire.kind === 'acp')
  if (!row || !launch) throw new Error(`the registry row of ${harness} has no ACP launch`)
  const route = Object.values((row.product as unknown as { envVars?: Record<string, unknown> } | undefined)?.envVars ?? {})
    .filter((name): name is string => typeof name === 'string')
  const passthrough = [...new Set([...(launch.envPassthrough ?? []), ...route])]
  return passthrough.length > 0 ? { ...launch, envPassthrough: passthrough } : launch
}
