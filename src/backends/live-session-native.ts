/**
 * The one adapter from a shared wire driver's live session to the Bridge's `NativeSession`. Today it serves
 * the ACP wire: one retained `<bin> acp` process holding one agent session across Bridge turns, driven by
 * the shared ACP client of `@tangle-network/sdk-cli-runner`. Measured on hermes 0.23.2:
 *
 * - The agent serves requests concurrently, so a `session/prompt` sent while another runs is answered
 *   on its own. hermes's ACP command `/steer <text>` gives guidance to the running turn: it is answered
 *   at once ("Steer queued for the active turn"), and hermes applies the text after the running tool
 *   call, inside the same prompt, whose answer then follows it.
 * - hermes posts its own reply to a command as an `agent_message_chunk` without a `messageId`; model
 *   text carries one. A chunk without one while a steer is in flight is that steer's receipt, not text.
 * - `session/resume` of a stored session replays its history as `session/update` before answering;
 *   updates outside a turn are never a turn's output.
 *
 * Measured on Gemini CLI 0.68 (`gemini --acp`):
 *
 * - The agent has no command that adds guidance to a running prompt. A second `session/prompt` ends
 *   the running one: its tool call is reported `failed` ("Tool call aborted"), it is answered
 *   `stopReason: cancelled`, and the agent answers the new prompt in the same session, with the
 *   earlier turns still in its history.
 * - Its message chunks carry no `messageId`, and each tool call asks `session/request_permission`.
 *
 * Copilot CLI, Qwen Code and Grok CLI are measured in acp-agents.ts.
 *
 * Every `session/request_permission` reaches the Bridge, which answers it by the turn's interaction
 * policy; `session/cancel` stops the running prompt. A steer that is a prompt or an interrupt is the shared
 * client's; this file keeps what the Bridge adds (usage, receipts, frames and the process's life).
 */

import { PassThrough } from 'node:stream'
import {
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import {
  AcpProtocolError, AcpRequestError, AcpTimeoutError, connectAcp,
  type AcpConnection, type AcpFrame, type AcpMcpServer, type AcpSession, type AcpWire,
} from '@tangle-network/sdk-cli-runner/wire/acp'
import type { SessionStart, Transport, WireEvent } from '@tangle-network/sdk-cli-runner/wire/types'
import type { NativeSession } from './types.js'
import { BackendError } from './types.js'
import { NativeChild } from './native-child.js'
import type { Spawner } from '../executors/types.js'

/** Bridge-made frame ending a turn; ACP agents never send this type. */
export const ACP_TURN_SETTLED = 'cli-bridge.acp.turn_settled'
/** A permission request the agent is waiting on, as the turn reads it. */
export const ACP_PERMISSION = 'cli-bridge.acp.permission'
const CANCEL_GRACE_MS = 2_000
const CLOSE_GRACE_MS = 5_000

/** How an agent takes input for its running turn. */
export type AcpSteer =
  /**
   * A command of the agent's own (`/steer` for hermes), sent as a concurrent `session/prompt`. The
   * agent answers it at once and applies the text after the running tool call, inside the same prompt.
   */
  | { command: string }
  /**
   * The input is itself a second `session/prompt` (Gemini CLI). The agent ends the running prompt,
   * aborting its tool call, and answers the input; the Bridge turn goes on with that answer.
   */
  | 'prompt'
  /**
   * As `prompt`, for an agent that queues a second `session/prompt` behind the running one (Grok CLI)
   * or refuses it (DeepSeek Harness): the Bridge sends `session/cancel`, waits for the agent to answer
   * the running prompt, then sends the input as the turn's next prompt.
   */
  | 'interrupt'

/** ACP's token counts for a prompt, by the protocol's names. */
export type AcpUsage = Partial<Record<typeof ACP_USAGE_KEYS[number], number>>
const ACP_USAGE_KEYS = ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens'] as const

/**
 * Where an agent that keeps its token counts outside ACP records them: the session's running totals,
 * read by the agent's session id. Undefined while the agent has recorded none.
 */
export type AcpUsageSource = (agentSessionId: string) => Promise<AcpUsage | undefined>
const USAGE_SETTLE_MS = 2_000

/**
 * The tokens a session used since `before`, from its usage source. An agent writes its totals as it ends
 * a turn, so this polls until they move; totals that never move leave the turn's usage unreported.
 */
export async function acpUsageSince(source: AcpUsageSource, agentSessionId: string, before: AcpUsage):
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

/** Grok's names for two of ACP's counts. */
const ACP_USAGE_ALIASES: Partial<Record<typeof ACP_USAGE_KEYS[number], string>> = {
  thoughtTokens: 'reasoningTokens',
  cachedWriteTokens: 'cacheCreationTokens',
}

function acpUsageCounts(value: unknown): AcpUsage | undefined {
  const source = record(value)
  if (!source) return undefined
  const counts: AcpUsage = {}
  for (const key of ACP_USAGE_KEYS) {
    const alias = ACP_USAGE_ALIASES[key]
    const count = source[key] ?? (alias ? source[alias] : undefined)
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) counts[key] = count
  }
  return Object.keys(counts).length > 0 ? counts : undefined
}

/**
 * How an agent's session carries a profile beyond its MCP servers: its model and reasoning effort through
 * ACP's `session/set_config_option`, and its prompt as the `_meta` fields of `session/new` that replace or
 * append to the agent's system prompt (Grok, acp-agents.ts).
 */
export interface AcpSessionControls {
  models?: boolean
  prompt?: { replace?: string; append?: string }
}

/** What a turn's session opens with: `_meta` for `session/new`, then each config option, in order. */
export interface AcpSessionSetup {
  meta?: Record<string, unknown>
  config: Array<{ configId: string; value: string }>
}

/**
 * Set the session's config options in order. Each must be one the agent's latest option list offers for
 * that id (a model's reasoning efforts follow the model), else the turn is refused before any prompt.
 */
export async function applyAcpSessionConfig(
  name: string,
  request: (method: string, params: unknown) => Promise<unknown>,
  sessionId: string,
  opened: unknown,
  config: AcpSessionSetup['config'],
): Promise<void> {
  let options = record(opened)?.configOptions
  for (const { configId, value } of config) {
    const listed = Array.isArray(options) ? options.map(record).find((option) => option?.id === configId) : undefined
    const offered = Array.isArray(listed?.options) ? listed.options.flatMap((option) => {
      const entry = record(option)
      return typeof entry?.value === 'string' ? [entry.value] : []
    }) : null
    // `<agent>/default` takes the agent's own `default` model where it lists one (Cursor's Auto under a Cursor key),
    // else leaves the model the agent's configuration names.
    if (configId === 'model' && value === 'default' && !offered?.includes(value)) continue
    if (offered && !offered.includes(value)) {
      throw new BackendError(`${name} offers ${configId} ${offered.join(', ')} for this session, not ${JSON.stringify(value)}`,
        'not_configured', undefined, { providerDispatch: 'not_started' })
    }
    options = record(await request('session/set_config_option', { sessionId, configId, value }))?.configOptions ?? options
  }
}

/**
 * The tokens one prompt used, where the agent reports them: ACP's `usage` on the `session/prompt`
 * result (hermes, Copilot CLI), else `_meta.usage` on it (Grok CLI), else the sum of the `_meta.usage`
 * its message chunks carry, one per model call (Qwen Code).
 */
export function acpPromptUsage(result: unknown, chunkUsage: readonly unknown[]): AcpUsage | undefined {
  const answer = record(result)
  const reported = acpUsageCounts(answer?.usage) ?? acpUsageCounts(record(answer?._meta)?.usage)
  if (reported) return reported
  const summed: AcpUsage = {}
  for (const counts of chunkUsage.map((usage) => acpUsageCounts(usage))) {
    for (const key of ACP_USAGE_KEYS) {
      const count = counts?.[key]
      if (count !== undefined) summed[key] = (summed[key] ?? 0) + count
    }
  }
  return Object.keys(summed).length > 0 ? summed : undefined
}

/** The `_meta.usage` a message chunk carries (Qwen Code reports each model call's usage this way). */
export function acpChunkUsage(update: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return update?.sessionUpdate === 'agent_message_chunk' ? record(record(update._meta)?.usage) : undefined
}

export interface LiveSessionNativeOptions {
  /** Backend name, used in errors. */
  name: string
  capabilities: AgentEnvironmentCapabilities
  cwd: string
  mcpServers: Array<Record<string, unknown>>
  /** An agent session id to continue; null creates one. */
  resumeSessionId: string | null
  /** How the agent takes input for its running turn, or null when it takes none. */
  steer: AcpSteer | null
  /** Where the agent puts a prompt's token counts: its launch's `usage` slot. Default: the prompt result. */
  usage?: AcpWire['usage']
  /** True when a prompt result's usage totals every prompt the process has answered (Copilot CLI). */
  cumulativeUsage?: boolean
  /** The agent's own record of its token counts, for an agent whose ACP answers carry none. */
  usageSource?: AcpUsageSource
  /** Bound on every request except a prompt. */
  requestTimeoutMs: number
  /** The profile's session `_meta` and config options, for an agent with session controls. */
  setup?: AcpSessionSetup
  cleanup: () => void | Promise<void>
}

interface TurnState {
  /** Steer commands sent and not yet answered. */
  steering: number
  settled: boolean
  /** Frames for the turn's reader, in the order they arose. */
  frames: Record<string, unknown>[]
  /** The `_meta.usage` of the turn's message chunks. */
  chunkUsage: Record<string, unknown>[]
  /** The usage record the shared client read off the prompt's answer. */
  reported?: unknown
}

type PermissionOption = { optionId: string; kind: string }

/**
 * One retained ACP session as a Bridge `NativeSession`, on the shared ACP client of
 * `@tangle-network/sdk-cli-runner`: the client owns JSON-RPC, framing, `initialize`, opening, resuming and
 * configuring the session, prompts, steers, cancels and permission requests. This class owns what the Bridge
 * adds: the process's life (`NativeChild`), the frames its turn reader takes (`session/update`, a steer's
 * receipt, a permission and the settle frame), each turn's usage and the context boundary.
 */
export class LiveSessionNative implements NativeSession {
  readonly capabilities: AgentEnvironmentCapabilities
  private readonly life: NativeChild
  private readonly transport: Transport
  private connection: AcpConnection | null = null
  private session: AcpSession | null = null
  private turnState: TurnState | null = null
  private completedTurns = 0
  private readonly permissions = new Map<string, PermissionOption[]>()
  private abortInFlight: Promise<void> | null = null
  /** The usage totals of the process's last answered prompt, for an agent that reports totals. */
  private usageTotals: AcpUsage = {}
  /** Whether `usageTotals` holds the usage source's totals as the session opened. */
  private usageBaselined = false

  constructor(spawned: Awaited<ReturnType<Spawner>>, private readonly options: LiveSessionNativeOptions) {
    this.capabilities = options.capabilities
    this.life = new NativeChild(spawned, {
      names: { process: `${options.name} acp`, session: `${options.name} native session` },
      // The shared client reads the agent's stdout.
      onStdout: () => {},
      onEnd: () => {
        this.permissions.clear()
        this.connection?.close()
      },
      cleanup: options.cleanup,
    })
    const child = spawned.child
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode })
      else child.once('close', (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }))
    })
    this.transport = {
      kind: 'stdio',
      stdin: child.stdin!,
      stdout: child.stdout!,
      stderr: child.stderr ?? new PassThrough(),
      exited,
      kill: (signal) => { child.kill(signal) },
    }
  }

  providerSessionId(): string | null { return this.session?.nativeSessionId ?? null }
  isClosed(): boolean { return this.life.closed }
  onClose(listener: (reason: Error) => void): () => void { return this.life.onClose(listener) }
  whenClosed(): Promise<void> { return this.life.whenClosed() }

  /** Initialize the agent, then continue the given session (resume, else load) or create one, and apply its config. */
  async start(signal?: AbortSignal): Promise<void> {
    const { name, cwd, mcpServers, resumeSessionId, setup, requestTimeoutMs } = this.options
    const onAbort = (): void => { void this.life.terminate().catch(() => {}) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      signal?.throwIfAborted()
      // The Bridge serves no client capability past the base protocol: no file system, terminal or form.
      const connection = await connectAcp(this.transport, { timeoutMs: requestTimeoutMs, capabilities: {} })
      this.connection = connection
      const agent = record(connection.agent.agentCapabilities)
      const reopens = record(record(agent?.sessionCapabilities)?.resume) !== undefined || agent?.loadSession === true
      // An agent that cannot reopen a session starts a new one.
      const start: SessionStart = resumeSessionId && reopens
        ? { mode: 'resume', cwd, nativeSessionId: resumeSessionId }
        : { mode: 'new', cwd }
      // `<agent>/default` leaves the model the agent's configuration names.
      const config = (setup?.config ?? []).filter(({ configId, value }) => !(configId === 'model' && value === 'default'))
      try {
        this.session = await connection.open(
          { steer: this.options.steer ?? 'interrupt', mcp: 'session', usage: this.options.usage ?? 'prompt-result', load: 'load' },
          start,
          { meta: start.mode === 'new' ? setup?.meta ?? {} : {}, configOptions: config.map(({ configId, value }) => ({ id: configId, value })) },
          { mcpServers: mcpServers as unknown as AcpMcpServer[], onUpdate: (params) => this.observe(params) },
        )
      } catch (error) {
        if (config.length > 0 && (error instanceof AcpRequestError || error instanceof AcpProtocolError)) {
          throw new BackendError(`${name} refused the session's ${config.map(({ configId, value }) => `${configId} ${JSON.stringify(value)}`).join(', ')}: ${error.message}`,
            'not_configured', undefined, { providerDispatch: 'not_started' })
        }
        throw error
      }
    } catch (error) {
      if (error instanceof BackendError) throw error
      if (signal?.aborted) throw new BackendError(`${name} acp start was cancelled`, 'aborted')
      if (error instanceof AcpTimeoutError) throw new BackendError(`${name} acp did not answer ${error.method} within ${error.timeoutMs}ms`, 'timeout')
      throw new BackendError(`${name} acp error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400), 'upstream')
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async *turn(prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
    const session = this.session
    if (this.life.closed || !session) throw new BackendError(`${this.options.name} native session is closed`, 'upstream')
    if (this.turnState) throw new BackendError(`${this.options.name} native session already has an active turn`, 'upstream')
    const state: TurnState = { steering: 0, settled: false, frames: [], chunkUsage: [] }
    this.turnState = state
    const source = this.options.usageSource
    if (source && !this.usageBaselined) {
      this.usageTotals = await source(session.nativeSessionId).catch(() => undefined) ?? {}
      this.usageBaselined = true
    }
    const onAbort = (): void => { void this.abort().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      let error: string | undefined
      try {
        // Cancelling is `abort`'s, which stops the process; the client's own prompt is never aborted under it.
        const events = session.prompt({ blocks: [{ type: 'text', text: prompt }], turnControls: [] }, new AbortController().signal)
        for await (const event of events) {
          this.read(session, state, event)
          while (state.frames.length > 0) yield state.frames.shift()
        }
      } catch (failure) {
        if (signal.aborted || this.life.closed) throw this.life.error ?? failure
        error = failure instanceof Error ? failure.message : String(failure)
      }
      while (state.frames.length > 0) yield state.frames.shift()
      yield await this.settle(state, session, error)
    } catch (error) {
      if (signal.aborted) await this.abort()
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      state.settled = true
      if (this.turnState === state) this.turnState = null
    }
  }

  /**
   * Resolves once the agent has taken the input for the running turn. With a steer command the turn then
   * carries a raw `{ type: 'steer', operationId, state: 'queued' }` and the agent applies the input at its
   * next safe point. With a steer that is a prompt, or that interrupts the running one, it carries
   * `state: 'applied'`.
   */
  async steer(prompt: string, operationId?: string): Promise<void> {
    const state = this.turnState
    const session = this.session
    const steer = this.options.steer
    if (!steer) {
      throw new BackendError(`${this.options.name} acp takes no input for a running turn`, 'capability_denied')
    }
    if (this.life.closed || !session || !state || state.settled) {
      throw new BackendError(`${this.options.name} native session has no running turn to steer`, 'upstream')
    }
    const command = typeof steer === 'object'
    if (command) state.steering += 1
    let timer: NodeJS.Timeout | undefined
    try {
      const timeoutMs = this.options.requestTimeoutMs
      await Promise.race([
        session.steer([{ type: 'text', text: prompt }], operationId ?? ''),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BackendError(
            `${this.options.name} acp did not take the steer within ${timeoutMs}ms`, 'timeout')), timeoutMs)
          timer.unref?.()
        }),
      ])
    } catch (error) {
      if (error instanceof BackendError) throw error
      throw new BackendError(`${this.options.name} acp did not take the steer: ${error instanceof Error ? error.message : String(error)}`, 'upstream')
    } finally {
      clearTimeout(timer)
      if (command) state.steering -= 1
    }
    if (!state.settled) state.frames.push({ type: 'steer', ...(operationId ? { operationId } : {}), state: command ? 'queued' : 'applied' })
  }

  /** Ask the agent to cancel the running prompt, then stop the process. */
  async abort(): Promise<void> {
    if (this.life.closed) return this.life.startCleanup()
    this.abortInFlight ??= (async () => {
      try {
        const state = this.turnState
        if (this.session && state && !state.settled) {
          await Promise.race([
            this.session.cancel().catch(() => {}),
            new Promise((resolve) => { const timer = setTimeout(resolve, CANCEL_GRACE_MS); timer.unref?.() }),
          ])
        }
      } catch {
        // The run is cancelled whatever the agent answers.
      } finally {
        await this.life.terminate().catch(() => {})
        this.life.end(new Error(`${this.options.name} native session aborted`))
        try { await this.life.startCleanup() } finally { this.abortInFlight = null }
      }
    })()
    return this.abortInFlight
  }

  /** Answer one pending permission request: `allow_once` selects the agent's allow-once option, anything else rejects. */
  async respondToNativeInteraction(id: string, response: Record<string, unknown>): Promise<void> {
    const options = this.permissions.get(id)
    if (this.life.closed || !options || !this.session) {
      throw new BackendError(`${this.options.name} has no pending interaction with this id`, 'capability_denied')
    }
    this.permissions.delete(id)
    const pick = (kinds: string[]) => options.find((option) => kinds.includes(option.kind))
    const allow = response.cancelled !== true && response.value === 'allow_once'
    const option = response.cancelled === true ? undefined : allow ? pick(['allow_once']) : pick(['reject_once', 'reject_always'])
    await this.session.respond(id, option
      ? { id, outcome: allow ? 'accepted' : 'declined', data: { optionId: option.optionId } }
      : { id, outcome: 'cancelled' })
  }

  /** The agent session and the number of turns this process has completed in it, read only between turns. */
  async contextBoundary(input: {
    runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: string
  }): Promise<NativeContextBoundaryProof | null> {
    const sessionId = this.session?.nativeSessionId
    if (this.life.closed || this.turnState || !sessionId || this.completedTurns === 0) return null
    const revision = `acp:${sessionId}:${this.completedTurns}`
    return {
      ...input,
      requestDigest: input.requestDigest as `sha256:${string}`,
      boundary: { kind: 'revision', revision: revision.length <= 512 ? revision : `id:${canonicalCandidateDigest(revision).slice(7)}` },
      observedAt: new Date().toISOString(),
    }
  }

  /** End stdin so the agent exits on its own, then stop what remains. */
  async close(): Promise<void> {
    if (!this.life.closed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_GRACE_MS)
        timer.unref?.()
        this.life.onClose(() => { clearTimeout(timer); resolve() })
        this.life.child.stdin?.end()
      })
    }
    this.connection?.close()
    this.life.end(new Error(`${this.options.name} native session closed`))
    await this.life.closing
  }

  /** One event of the shared client's prompt: a permission request becomes the turn's frame; usage is kept. */
  private read(session: AcpSession, state: TurnState, event: WireEvent): void {
    if (event.kind === 'usage') {
      state.reported = event.record
      return
    }
    if (event.kind !== 'interaction') return
    if (event.ask === 'question') {
      void session.respond(event.id, { id: event.id, outcome: 'cancelled' }).catch(() => {})
      return
    }
    const payload = record(event.payload) ?? {}
    const options = (Array.isArray(payload.options) ? payload.options : []).flatMap((option) => {
      const entry = record(option)
      return typeof entry?.optionId === 'string' && typeof entry.kind === 'string' ? [{ optionId: entry.optionId, kind: entry.kind }] : []
    })
    this.permissions.set(event.id, options)
    state.frames.push({ type: ACP_PERMISSION, id: event.id, toolCall: record(payload.toolCall) ?? {} })
  }

  /** One `session/update` of the running prompt, as the agent sent it. */
  private observe(params: AcpFrame): void {
    const state = this.turnState
    if (!state || state.settled) return
    const update = record(params.update)
    const chunkUsage = acpChunkUsage(update)
    if (chunkUsage) state.chunkUsage.push(chunkUsage)
    if (state.steering > 0 && update?.sessionUpdate === 'agent_message_chunk' && update.messageId === undefined) {
      state.frames.push({ type: 'steer.receipt', update })
      return
    }
    state.frames.push({ type: 'session/update', update })
  }

  /** The frame that ends the turn, with the usage the agent reported for it. */
  private async settle(state: TurnState, session: AcpSession, error: string | undefined): Promise<Record<string, unknown>> {
    state.settled = true
    let usage: AcpUsage | undefined
    if (error === undefined) {
      this.completedTurns += 1
      usage = acpPromptUsage({ usage: state.reported }, state.chunkUsage)
      const source = this.options.usageSource
      if (source) {
        const seen = await acpUsageSince(source, session.nativeSessionId, this.usageTotals)
        if (seen) this.usageTotals = seen.totals
        usage ??= seen?.delta
      } else if (this.options.cumulativeUsage && usage) {
        const totals = usage, delta: AcpUsage = {}
        for (const key of ACP_USAGE_KEYS) {
          const count = totals[key]
          if (count !== undefined) delta[key] = Math.max(0, count - (this.usageTotals[key] ?? 0))
        }
        usage = delta
        this.usageTotals = totals
      }
    }
    return { type: ACP_TURN_SETTLED, stopReason: session.stopReason, usage, ...(error === undefined ? {} : { error }) }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
