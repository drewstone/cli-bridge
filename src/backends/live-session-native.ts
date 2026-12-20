/**
 * The one adapter between the shared wire drivers (agent-container's sdk-cli-runner, `wire/<kind>`) and the
 * Bridge's `NativeSession`. The Bridge launches the process (its spawner, jail, environment and credentials) and
 * hands the driver the process's stdio as a `Transport`; the driver speaks the wire. Every ACP agent the Bridge
 * runs (`acpAgentLaunch` below, gemini.ts) opens its session here, on the same client the Sandbox uses.
 *
 * A turn yields the driver's `WireEvent`s as `{ type: LIVE_WIRE_EVENT, event }` frames, a steer's receipt as
 * `{ type: 'steer', operationId, state }` (`queued` for an agent command applied at its next safe point, `applied`
 * once a second prompt or an interrupt carried it), and ends with one `{ type: LIVE_TURN_SETTLED }` frame carrying the
 * stop reason and the turn's usage, decoded once by harness-sessions' `decodeUsage` with the usage row the
 * launch names (native-turn.ts reads these frames).
 */

import {
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
  type InteractionResponse,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow, WireLaunch } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { USAGE_ROWS, UsageDecodeError, decodeUsage, usageState, type UsageRow, type UsageState } from '@tangle-network/harness-sessions'
import { connectAcp, type AcpConnection, type AcpMcpServer, type AcpSession } from '@tangle-network/sdk-cli-runner/wire/acp'
import type { ContentBlock, Transport, WireEvent } from '@tangle-network/sdk-cli-runner/wire/types'
import type {
  BackendHealth, ChatDelta, ChatMessage, ChatRequest, NativeRunnerCommand, NativeSession, NativeSessionBackend,
} from './types.js'
import { BackendError } from './types.js'
import { NativeChild } from './native-child.js'
import type { SpawnResult, Spawner } from '../executors/types.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { hostRequestJail } from '../jail/host-request.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'
import type { SessionRecord } from '../sessions/store.js'
import { contentToText } from './content.js'
import { buildAcpMcpServers, resolveMcpServers, writeMcpConfigFile, type MaterializedMcpConfig } from './profile-mcp.js'
import { resolvePromptMessages } from './profile-prompt.js'
import { resolveAgentProfile, resolveRequestedReasoningEffort } from './profile-support.js'
import { versionHealth } from './health.js'
import { acpHarnesses, type AcpHarnessName } from '../config.js'
import { cursorEnvironment } from '../lib/cursor-auth.js'

/** One agent's ACP launch, in the registry's shape. */
export type AcpLaunch = Extract<WireLaunch, { kind: 'acp' }>

/** A frame carrying one of the driver's `WireEvent`s. */
export const LIVE_WIRE_EVENT = 'cli-bridge.live.event'
/** The Bridge-made frame that ends a turn: `{ stopReason, usage?, error? }`. */
export const LIVE_TURN_SETTLED = 'cli-bridge.live.turn_settled'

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
  let current: unknown = error
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const rpc = current as Error & { code?: unknown; data?: unknown }
    if (typeof rpc.code === 'number') return JSON.stringify({ code: rpc.code, message: rpc.message, data: rpc.data })
    if (!(current.cause instanceof Error)) break
    current = current.cause
  }
  return error instanceof Error ? error.message : String(error)
}

/** The spawned process's stdio as the drivers' transport; the Bridge's executor stops it. */
function stdioTransport(spawned: SpawnResult, stop: () => void): Extract<Transport, { kind: 'stdio' }> {
  const { child } = spawned
  if (!child.stdin || !child.stdout || !child.stderr) throw new Error('the process has no stdio pipes')
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode })
    else child.once('close', (code, signal) => resolve({ code, signal }))
  })
  return { kind: 'stdio', stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill: () => stop() }
}

export interface OpenNativeSessionOptions {
  /** Backend name, used in errors. */
  name: string
  capabilities: AgentEnvironmentCapabilities
  cwd: string
  mcpServers: ReadonlyArray<Record<string, unknown>>
  /** An agent session id to continue; null opens a new one. */
  resumeSessionId: string | null
  setup?: AcpSessionSetup
  /** The agent's own record of its token counts, for a launch whose `usage` is `session-store`. */
  usageSource?: AcpUsageSource
  /** How the Bridge turns a turn's text into the blocks it sends (Kimi's slash-neutral blocks); default one text block. */
  promptBlocks?: (prompt: string) => ContentBlock[]
  /** Session calls the Bridge makes once the session is open, before its first prompt (Kimi's model and permission mode). */
  afterOpen?: (live: AcpSession) => Promise<void>
  /** Bound on every request except a prompt. */
  requestTimeoutMs: number
  cleanup: () => void | Promise<void>
}

/**
 * Open a live session on `launch` over the process the Bridge spawned, and wrap it as a `NativeSession`. On
 * failure the process is stopped and its cleanup has run.
 */
export async function openNativeSession(launch: AcpLaunch, spawned: SpawnResult, options: OpenNativeSessionOptions, signal?: AbortSignal):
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

interface TurnState {
  settled: boolean
  /** Replies owed for steers sent as an agent command: the next chunks without a `messageId` are those replies. */
  receipts: number
  /** Receipts of steers the agent took, yielded before the turn's next event. */
  steered: Array<{ type: 'steer'; operationId?: string; state: 'queued' | 'applied' }>
}

export class LiveNativeSession implements NativeSession {
  readonly capabilities: AgentEnvironmentCapabilities
  private readonly life: NativeChild
  private readonly transport: Extract<Transport, { kind: 'stdio' }>
  private connection: AcpConnection | null = null
  private live: AcpSession | null = null
  private turnState: TurnState | null = null
  private completedTurns = 0
  /** The update just read was a steer command's reply, not model text. */
  private receipt = false
  private readonly usageRow: UsageRow | null
  private usage: UsageState = usageState()
  /** The usage source's totals after the last turn, for a launch whose `usage` is `session-store`. */
  private storeTotals: AcpUsage | null = null
  private abortInFlight: Promise<void> | null = null

  constructor(private readonly launch: AcpLaunch, spawned: SpawnResult, private readonly options: OpenNativeSessionOptions) {
    this.capabilities = options.capabilities
    if (launch.usage === 'session-store' && !options.usageSource) {
      throw new Error(`${options.name} reports its usage in its session store, and the Bridge has no reader for it`)
    }
    this.usageRow = usageRowFor(launch)
    this.life = new NativeChild(spawned, {
      names: { process: `${options.name} acp`, session: `${options.name} native session` },
      onStdout: () => {},
      onEnd: () => { this.connection?.close() },
      cleanup: options.cleanup,
    })
    this.transport = stdioTransport(spawned, () => { void this.life.terminate().catch(() => {}) })
  }

  providerSessionId(): string | null { return this.live?.nativeSessionId ?? null }
  isClosed(): boolean { return this.life.closed }
  onClose(listener: (reason: Error) => void): () => void { return this.life.onClose(listener) }
  whenClosed(): Promise<void> { return this.life.whenClosed() }

  /** Initialize the agent, then open the session: continue the given one, or create one with its setup. */
  async start(signal?: AbortSignal): Promise<void> {
    const { name, cwd, mcpServers, resumeSessionId, setup, requestTimeoutMs } = this.options
    const opening = (async () => {
      this.connection = await connectAcp(this.transport, { timeoutMs: requestTimeoutMs })
      return await this.connection.open(this.launch,
        resumeSessionId ? { mode: 'resume', cwd, nativeSessionId: resumeSessionId } : { mode: 'new', cwd },
        { meta: resumeSessionId ? {} : { ...setup?.meta }, configOptions: [...(setup?.config ?? [])] },
        {
          mcpServers: mcpServers as unknown as AcpMcpServer[],
          onUpdate: (frame) => {
            const update = frame.update as Record<string, unknown> | undefined
            const state = this.turnState
            this.receipt = !!state && state.receipts > 0 && update?.sessionUpdate === 'agent_message_chunk' && update.messageId === undefined
            if (this.receipt && state) state.receipts -= 1
          },
        })
    })()
    const aborted = new Promise<never>((_, reject) => {
      const fail = (): void => reject(new BackendError(`${name} acp session start was cancelled`, 'aborted'))
      if (signal?.aborted) fail()
      else signal?.addEventListener('abort', fail, { once: true })
    })
    aborted.catch(() => {})
    try {
      this.live = await Promise.race([opening, aborted])
      if (this.options.afterOpen) await Promise.race([this.options.afterOpen(this.live), aborted])
    } catch (error) {
      if (error instanceof BackendError) throw error
      const detail = acpErrorDetail(error)
      // A config option or model the agent refused is the request's, and no prompt was sent.
      if ((setup?.config.length || this.options.afterOpen) && /config|option|model|mode/iu.test(detail)) {
        const asked = setup?.config.map(({ id, value }) => `${id} ${JSON.stringify(value)}`).join(', ') || 'session setup'
        throw new BackendError(`${name} refused the session's ${asked}: ${detail.slice(0, 300)}`,
          'not_configured', undefined, { providerDispatch: 'not_started' })
      }
      throw new BackendError(`${name} acp could not open its session: ${detail.slice(0, 300)}${this.stderrTail()}`, 'upstream')
    }
  }

  private stderrTail(): string {
    const tail = this.life.stderr.render(300)
    return tail ? ` (${tail})` : ''
  }

  async *turn(prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
    const live = this.live
    if (this.life.closed || !live) throw new BackendError(`${this.options.name} native session is closed`, 'upstream')
    if (this.turnState) throw new BackendError(`${this.options.name} native session already has an active turn`, 'upstream')
    const state: TurnState = { settled: false, receipts: 0, steered: [] }
    this.turnState = state
    const source = this.options.usageSource
    if (source && this.storeTotals === null) this.storeTotals = await source(live.nativeSessionId).catch(() => undefined) ?? {}
    let usage: LiveUsage | undefined
    let stop: Extract<WireEvent, { kind: 'stop' }> | undefined
    const onAbort = (): void => { void this.abort().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      try {
        for await (const event of live.prompt({ blocks: this.blocks(prompt), turnControls: [] }, signal)) {
          yield* state.steered.splice(0)
          if (event.kind === 'text' && this.receipt) { yield { type: 'steer.receipt', text: event.delta }; continue }
          if (event.kind === 'usage') { usage = this.decode(event.record, usage); continue }
          if (event.kind === 'stop') { stop = event; continue }
          yield { type: LIVE_WIRE_EVENT, event }
        }
      } catch (error) {
        if (signal.aborted || this.life.closed) throw error
        stop = { kind: 'stop', reason: 'error', error: acpErrorDetail(error) }
      }
      if (source && stop?.reason !== 'error') {
        const seen = await usageSince(source, live.nativeSessionId, this.storeTotals ?? {})
        if (seen) { usage = storeUsage(seen.delta); this.storeTotals = seen.totals }
      }
      yield* state.steered.splice(0)
      state.settled = true
      if (stop?.reason !== 'error') this.completedTurns += 1
      yield {
        type: LIVE_TURN_SETTLED,
        stopReason: stop?.reason ?? 'end',
        ...(counted(usage) ? { usage } : {}),
        ...(stop?.reason === 'error' ? { error: stop.error ?? 'the agent failed the turn' } : {}),
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.turnState === state) this.turnState = null
      this.receipt = false
    }
  }

  private blocks(prompt: string): ContentBlock[] {
    return this.options.promptBlocks?.(prompt) ?? [{ type: 'text', text: prompt }]
  }

  /** One usage record of the turn, through the launch's usage row. Counters it cannot read leave it unreported. */
  private decode(record: unknown, total: LiveUsage | undefined): LiveUsage | undefined {
    if (!this.usageRow) return total
    try {
      const { usage, state } = decodeUsage(this.usageRow, usageCarrier(this.launch, record), this.usage)
      this.usage = state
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
    const command = typeof this.launch.steer === 'object' && 'command' in this.launch.steer
    if (command) state.receipts += 1
    try {
      const { applied } = await live.steer(this.blocks(prompt), operationId ?? '')
      if (!state.settled) state.steered.push({ type: 'steer', ...(operationId ? { operationId } : {}), state: applied === 'queued' ? 'queued' : 'applied' })
    } catch (error) {
      if (command) state.receipts = Math.max(0, state.receipts - 1)
      throw new BackendError(`${this.options.name} acp did not take the steer: ${error instanceof Error ? error.message : String(error)}`, 'upstream')
    }
  }

  /** Answer one pending interaction: `allow_once` accepts, anything else refuses, `cancelled` cancels. */
  async respondToNativeInteraction(id: string, response: Record<string, unknown>): Promise<void> {
    const live = this.live
    if (this.life.closed || !live) throw new BackendError(`${this.options.name} has no pending interaction with this id`, 'capability_denied')
    const reply: InteractionResponse = response.cancelled === true ? { id, outcome: 'cancelled' }
      : response.value === 'allow_once' || response.confirmed === true ? { id, outcome: 'accepted' }
      : { id, outcome: 'declined' }
    try {
      await live.respond(id, reply)
    } catch (error) {
      throw new BackendError(`${this.options.name} has no pending interaction with this id`, 'capability_denied', error instanceof Error ? error : undefined)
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

  /** The agent session and the number of turns this process has completed in it, read only between turns. */
  async contextBoundary(input: {
    runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: string
  }): Promise<NativeContextBoundaryProof | null> {
    const sessionId = this.live?.nativeSessionId
    if (this.life.closed || this.turnState || !sessionId || this.completedTurns === 0) return null
    const revision = `acp:${sessionId}:${this.completedTurns}`
    return {
      ...input,
      requestDigest: input.requestDigest as `sha256:${string}`,
      boundary: { kind: 'revision', revision: revision.length <= 512 ? revision : `id:${canonicalCandidateDigest(revision).slice(7)}` },
      observedAt: new Date().toISOString(),
    }
  }

  /** Close the session, end stdin so the agent exits on its own, then stop what remains. */
  async close(): Promise<void> {
    if (!this.life.closed) {
      await this.live?.close().catch(() => {})
      this.connection?.close()
      await new Promise<void>((resolve) => {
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
 * What a retained ACP session proves: continuation in one agent process, permission requests answered by the
 * turn's policy, and the profile surfaces ACP carries (MCP servers inline in `session/new`; the system prompt
 * and instructions only for an agent whose `session/new` takes them; no tool controls).
 */
export function acpNativeCapabilities(backend: string, controls: AcpSessionControls = {}): AgentEnvironmentCapabilities {
  const generic = genericCliBridgeCapabilities(backend)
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
    interactions: { kinds: ['permission'], answerFieldTypes: ['select'], responseScopes: ['interaction'],
      secretAnswers: false, concurrentRequests: false, replay: true, responseIdempotency: true },
    workspace: { ...generic.workspace, read: true, write: true, exec: true, git: true },
  }
}

/** What the Bridge itself prepares for an agent's launch, keyed by harness id; none of it is part of a launch. */
export interface AcpAgentHooks {
  /** Adds the agent's credential to its environment from an owner-only file, never argv (Grok's Cursor key). */
  credentials?: (env: NodeJS.ProcessEnv) => Promise<NodeJS.ProcessEnv>
  /** Further model-id prefixes that reach this agent, such as `cursor` for Grok. */
  aliases?: string[]
  /** How a session takes the profile's model, reasoning effort and prompt where the row does not say; without it they are refused. */
  session?: AcpSessionControls
  /** The agent's own record of its token counts, for a launch whose `usage` is `session-store`. */
  usageSource?: AcpUsageSource
}

/**
 * The running totals a harness-sessions store usage row names (`source: 'store'`), read by the agent's session
 * id and decoded by `decodeUsage`: DeepSeek Harness's projection cache, `<DSH_HOME or ~/.dsh>/storages/...`.
 */
function storeUsageSource(row: UsageRow): AcpUsageSource {
  const store = row.store
  if (row.source !== 'store' || !store) throw new Error(`usage row ${row.wire} is not read from a session store`)
  const [home, ...rest] = store.root.split('/')
  return async (agentSessionId) => {
    if (!/^[\w.-]{1,128}$/u.test(agentSessionId)) return undefined
    const root = (store.homeEnv && process.env[store.homeEnv]?.trim()) || join(homedir(), home ?? '')
    for (const file of store.files) {
      const text = await readFile(join(root, ...rest, file.replaceAll('{id}', agentSessionId)), 'utf8').catch(() => '')
      if (!text) continue
      try {
        const { usage } = decodeUsage(row, JSON.parse(text), usageState())
        if (!usage) return undefined
        return {
          ...(usage.input !== null ? { inputTokens: usage.input } : {}),
          ...(usage.output !== null ? { outputTokens: usage.output } : {}),
          ...(usage.reasoning !== null ? { thoughtTokens: usage.reasoning } : {}),
          ...(usage.cacheRead !== null ? { cachedReadTokens: usage.cacheRead } : {}),
          ...(usage.cacheWrite !== null ? { cachedWriteTokens: usage.cacheWrite } : {}),
        }
      } catch { return undefined }
    }
    return undefined
  }
}

/**
 * hermes's launch as the Bridge measured it on 0.23.2 (`hermes acp`): it steers with its own `/steer` command,
 * whose reply is a message chunk without a `messageId` (read as the steer's receipt), and reports a prompt's
 * usage on its result. Its registry row sets `HERMES_INFERENCE_PROVIDER=openrouter` and counts usage as
 * running totals; a Bridge user's hermes answers from the provider its own `~/.hermes/config.yaml` names, which
 * that variable would override, so the Bridge keeps this launch until the row's is the agent's alone (H-hermes).
 */
const HERMES_ACP_LAUNCH: AcpLaunch = { kind: 'acp', args: ['acp'], steer: { command: '/steer' }, mcp: 'session', usage: 'prompt-result', load: 'load' }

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

/** Each ACP agent the Bridge serves (config.ts `acpHarnesses`), launched from its registry row. */
export const acpAgentLaunch = Object.fromEntries(acpHarnesses.map(([name, harness]) =>
  [name, harness === 'hermes' ? HERMES_ACP_LAUNCH : rowAcpLaunch(harness)])) as Record<AcpHarnessName, AcpLaunch>

/**
 * What only the Bridge does for an agent, keyed by backend name: Grok's Cursor key from its owner-only token
 * file, Cursor's model-id prefix and Grok's session controls; and, for a launch whose usage is in the agent's
 * session store, the reader its row's usage row names (DeepSeek Harness, `events.usage`).
 */
export const acpAgentHooks: Partial<Record<AcpHarnessName, AcpAgentHooks>> = {
  ...Object.fromEntries(acpHarnesses.flatMap(([name, harness]) => {
    const key = (HARNESS_ROWS as Readonly<Record<string, HarnessRow>>)[harness]?.events.usage
    const row = key ? (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[key] : undefined
    return acpAgentLaunch[name].usage === 'session-store' && row ? [[name, { usageSource: storeUsageSource(row) }]] : []
  })),
  grok: {
    credentials: cursorEnvironment,
    // Cursor's CLI is this agent now: a `cursor/<model>` caller reaches the same backend.
    aliases: ['cursor'],
    // Grok's row does not yet say how its ACP session takes a model, an effort or a prompt.
    session: { models: true, prompt: { replace: 'systemPromptOverride', append: 'rules' } },
  },
}

export interface AcpBackendOptions {
  /** Registry/backend name + model-id prefix: the harness id, e.g. 'hermes', 'github-copilot'. */
  name: string
  /** The Bridge's shorter key for the agent (`copilot`), also accepted as its model id. */
  alias?: string
  /** Binary to spawn, e.g. 'hermes'. */
  bin: string
  /**
   * How the agent starts, takes MCP servers, reports usage and takes input for a running turn: the registry's
   * ACP launch. Its `unattendedArgs`, after its `args`, start a one-shot turn, which has no interaction policy to
   * answer a permission request: the agent's own mode that runs every tool without asking.
   */
  launch: AcpLaunch
  hooks?: AcpAgentHooks
  /** Operator fallback when the caller omits `execution.timeoutMs`; zero means none. */
  timeoutMs: number
  /** Subprocess spawner; defaults to the scoped host spawner. */
  spawner?: Spawner
  /** The operator's jail settings; a retained session resolves its own jail from them, as the chat route does. */
  jailEnv?: NodeJS.ProcessEnv
}

/** Bound on every request except a prompt. */
const REQUEST_TIMEOUT_CAP_MS = 60_000

/** Launch args naming a private MCP config file, for a launch that takes its servers from one. */
function launchMcpConfigArgs(mcp: AcpLaunch['mcp']): ((path: string) => string[]) | null {
  if (mcp === 'session') return null
  if (mcp === 'config-file') throw new Error('an ACP launch whose MCP servers are a config file must name the arguments that pass it')
  const { configArgs } = mcp
  return (path) => configArgs.map((arg) => arg.replaceAll('{path}', () => path))
}

/** Render the (profile-preamble-prefixed) conversation into a single prompt string. */
function renderPrompt(messages: ChatMessage[]): string {
  if (messages.length === 1) return contentToText(messages[0]?.content ?? '')
  return messages
    .map((m) => (m.role === 'user' ? contentToText(m.content) : `[${m.role}] ${contentToText(m.content)}`))
    .join('\n\n')
}

/** A turn's usage as the chat stream reports it. */
function chatUsage(usage: LiveUsage | undefined): ChatDelta['usage'] | undefined {
  if (!counted(usage)) return undefined
  const fields = {
    input_tokens: usage!.input,
    output_tokens: usage!.output,
    reasoning_output_tokens: usage!.reasoning,
    cache_read_input_tokens: usage!.cacheRead,
    cache_write_input_tokens: usage!.cacheWrite,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, count]) => count !== undefined)) as ChatDelta['usage']
}

/**
 * One ACP agent as a Bridge backend, from its launch: a one-shot turn and a retained session both run on the
 * shared ACP client through {@link openNativeSession}. The agent answers with the model its own configuration
 * names: the model id is the bare backend name (the harness id) or its alias, and `<name>/<model>` is refused,
 * unless the agent selects its model per session (Grok): then `<name>/<model>` sets that model and the
 * profile's reasoning effort as config options, and `<name>` or `<name>/default` keeps its configured one.
 */
export class AcpBackend implements NativeSessionBackend {
  readonly name: string
  readonly defaultExecutionTimeoutMs: number
  readonly nativeModes = ['byob'] as const
  private readonly aliases: string[]
  private readonly bin: string
  private readonly launch: AcpLaunch
  private readonly env: Record<string, string>
  private readonly envPassthroughKeys: string[]
  private readonly hooks: AcpAgentHooks
  private readonly controls: AcpSessionControls
  private readonly mcpConfigArgs: ((path: string) => string[]) | null
  private readonly spawner: Spawner
  private readonly jailEnv: NodeJS.ProcessEnv | undefined

  constructor(opts: AcpBackendOptions) {
    const { launch, hooks = {} } = opts
    this.name = opts.name
    this.aliases = [this.name, opts.alias ?? opts.name, ...(hooks.aliases ?? [])]
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.bin = opts.bin
    this.launch = launch
    this.env = { ...launch.env }
    this.envPassthroughKeys = [...(launch.envPassthrough ?? []), ...Object.keys(this.env)]
    this.hooks = hooks
    this.controls = hooks.session ?? {}
    this.mcpConfigArgs = launchMcpConfigArgs(launch.mcp)
    if (launch.usage === 'session-store' && !hooks.usageSource) {
      throw new Error(`${opts.name} reports its usage in its session store, and the Bridge has no reader for it`)
    }
    this.spawner = opts.spawner ?? scopedHostSpawner
    this.jailEnv = opts.jailEnv
  }

  matches(model: string): boolean {
    return this.aliases.some((id) => model === id || model.startsWith(`${id}/`))
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    return versionHealth(this.name, this.bin, this.spawner, undefined, signal)
  }

  nativeCapabilities(): AgentEnvironmentCapabilities {
    return acpNativeCapabilities(this.name, this.controls)
  }

  /** One retained agent process per Bridge session; a session that already holds the agent's session id continues it. */
  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal): Promise<NativeSession> {
    // Refuses a profile prompt intent ACP cannot carry, exactly as a one-shot turn does.
    resolvePromptMessages(req, session, this.name)
    // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
    req.jailSpec ??= hostRequestJail(req, this.name, this.jailEnv ?? process.env)
    return await this.open(req, session, [...this.launch.args], signal)
  }

  async *chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    const prompt = renderPrompt(resolvePromptMessages(req, session, this.name))
    // The turn's signal cancels through the agent (`session/cancel`), then stops the process; it is not the spawn's.
    const native = await this.open(req, session, [...this.launch.args, ...(this.launch.unattendedArgs ?? [])])
    try {
      const id = native.providerSessionId()
      if (id) yield { internal_session_id: id }
      for await (const frame of native.turn(prompt, signal)) {
        const record = frame as Record<string, unknown>
        if (record.type === LIVE_WIRE_EVENT) {
          const event = record.event as WireEvent
          // Reasoning, plans and tool calls stay off the OpenAI content stream.
          if (event.kind === 'text' && event.delta) yield { content: event.delta }
          else if (event.kind === 'interaction') {
            // A one-shot turn has no retained interaction contract: answering would fabricate the user's approval.
            await native.respondToNativeInteraction(event.id, { cancelled: true }).catch(() => {})
            throw new BackendError(`${this.name} ACP permission requests require a retained native session; cli-bridge cannot answer this request safely`,
              'capability_denied')
          }
        } else if (record.type === LIVE_TURN_SETTLED) {
          if (typeof record.error === 'string') {
            yield { finish_reason: 'error' }
            throw new BackendError(`${this.name} acp: ${record.error.slice(0, 300)}`, 'upstream')
          }
          const usage = chatUsage(record.usage as LiveUsage | undefined)
          if (usage) yield { usage }
          yield { finish_reason: signal.aborted ? 'error' : record.stopReason === 'max_tokens' ? 'length' : 'stop' }
          return
        }
      }
      if (signal.aborted) throw new BackendError(`${this.name} acp turn was cancelled`, 'aborted')
    } catch (error) {
      if (error instanceof BackendError) throw error
      throw new BackendError(`${this.name} acp: ${error instanceof Error ? error.message : String(error)}`, signal.aborted ? 'aborted' : 'upstream')
    } finally {
      await native.close().catch(() => {})
    }
  }

  /** Spawn the agent with `args` under the turn's cwd, environment and jail, and open its session. */
  private async open(req: ChatRequest, session: SessionRecord | null, args: string[], signal?: AbortSignal): Promise<LiveNativeSession> {
    const setup = this.sessionSetup(req, session)
    const env = await this.environment()
    const cwd = req.cwd ?? session?.cwd ?? process.cwd()
    const mcp = this.mcpLaunch(req, session)
    const spawned = await this.spawner(this.bin, [...args, ...mcp.args], {
      ...(signal ? { signal } : {}), stdio: ['pipe', 'pipe', 'pipe'], cwd, env, envPassthroughKeys: this.envPassthroughKeys,
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
    }).catch((error: unknown) => { mcp.file?.cleanup(); throw error })
    const spawnError = spawned.spawnError?.()
    if (spawnError || !spawned.child.stdin || !spawned.child.stdout || !spawned.child.stderr) {
      await terminateSpawned(spawned).finally(() => { spawned.release(); mcp.file?.cleanup() })
      throw new BackendError(`${this.name} acp failed to start with stdin and stdout pipes`, 'upstream', spawnError ?? undefined)
    }
    return await openNativeSession(this.launch, spawned, {
      name: this.name,
      capabilities: acpNativeCapabilities(this.name, this.controls),
      cwd,
      mcpServers: mcp.inline,
      resumeSessionId: session?.internalId || null,
      ...(setup ? { setup } : {}),
      ...(this.hooks.usageSource ? { usageSource: this.hooks.usageSource } : {}),
      requestTimeoutMs: this.defaultExecutionTimeoutMs > 0 ? Math.min(this.defaultExecutionTimeoutMs, REQUEST_TIMEOUT_CAP_MS) : REQUEST_TIMEOUT_CAP_MS,
      cleanup: () => mcp.file?.cleanup(),
    }, signal)
  }

  /**
   * Where the turn's MCP servers go: inline in `session/new` (ACP's own mount point), or, for an agent that
   * ignores those, a private config file its launch args name. The session's cleanup removes the file.
   */
  private mcpLaunch(req: ChatRequest, session: SessionRecord | null):
    { inline: Array<Record<string, unknown>>; args: string[]; file: MaterializedMcpConfig | null } {
    const specs = resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true })
    if (!this.mcpConfigArgs) return { inline: buildAcpMcpServers(specs), args: [], file: null }
    const file = writeMcpConfigFile(specs, req.session_id, { typedStdio: true })
    return { inline: [], args: file ? this.mcpConfigArgs(file.configPath) : [], file }
  }

  /** The agent's environment: the operator's, the launch's own variables, then its credential. */
  private async environment(): Promise<NodeJS.ProcessEnv> {
    const env = { ...process.env, ...this.env }
    return this.hooks.credentials ? await this.hooks.credentials(env) : env
  }

  /**
   * What the session opens with, for an agent with session controls: the profile's prompt as `session/new`
   * `_meta`, then its model and reasoning effort as config options. Refused before any spawn when the agent
   * has no control for one of them.
   */
  private sessionSetup(req: ChatRequest, session: SessionRecord | null): AcpSessionSetup | undefined {
    const model = this.sessionModel(req.model)
    // Only an agent with session model control takes an effort; the others run their configured one.
    const effort = this.controls.models ? resolveRequestedReasoningEffort(req, session) : null
    const prompt = resolveAgentProfile(req, session)?.prompt
    const append = [prompt?.appendSystemPrompt, ...(prompt?.instructions ?? [])]
      .filter((text): text is string => typeof text === 'string' && text.trim().length > 0)
    const meta: Record<string, unknown> = {}
    if (typeof prompt?.systemPrompt === 'string' && this.controls.prompt?.replace) meta[this.controls.prompt.replace] = prompt.systemPrompt
    if (append.length > 0 && this.controls.prompt?.append) meta[this.controls.prompt.append] = append.join('\n\n')
    const config = [
      ...(model ? [{ id: 'model', value: model }] : []),
      ...(effort ? [{ id: 'reasoning_effort', value: effort }] : []),
    ]
    const hasMeta = Object.keys(meta).length > 0
    return hasMeta || config.length > 0 ? { ...(hasMeta ? { meta } : {}), config } : undefined
  }

  /**
   * The model the session selects, or null for the agent's configured one. An agent without session model
   * control runs the model its own configuration names, so a named model is refused instead of being dropped
   * while the configured one answers. `<name>/default` keeps the configured model.
   */
  private sessionModel(model: string): string | null {
    const prefix = this.aliases.find((id) => model === id || model.startsWith(`${id}/`))
    const named = prefix && model !== prefix ? model.slice(prefix.length + 1) : ''
    if (!prefix || (named && named !== 'default' && !this.controls.models)) {
      throw new BackendError(
        `backend ${this.name} runs the model ${this.name}'s own configuration names; request model "${this.name}" `
          + `instead of "${model}" and select the model in ${this.name}'s configuration`,
        'not_configured',
      )
    }
    return named && named !== 'default' ? named : null
  }
}
