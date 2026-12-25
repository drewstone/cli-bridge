/**
 * One retained `claude --print --input-format stream-json` process with stdin
 * held open. Message, steer and permission receipts are the ones measured on
 * Claude Code 2.1.325 with `--replay-user-messages`.
 */

import { randomUUID } from 'node:crypto'
import {
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import { readFile } from 'node:fs/promises'
import type { InteractionPolicy, NativeSession, NativeTurnOptions } from './types.js'
import { CLAUDE_QUESTION_TOOL, claudePermissionDecision } from './claude-interactions.js'
import { BackendError, policyAllows } from './types.js'
import { NativeChild } from './native-child.js'
import type { Spawner } from '../executors/types.js'

/** Bridge-made line ending a turn; Claude never prints this type. */
export const CLAUDE_TURN_SETTLED = 'turn_settled'
/**
 * Bridge-made line, `{ toolUseId, taskType, elapsedMs }`: Claude is idle and only the named background task keeps the
 * turn open. Written when that begins and every `BACKGROUND_WAIT_EVERY_MS` while it lasts, so a caller can tell a
 * turn that waits from a runner that stopped answering, and knows that a steer is read at once.
 */
export const CLAUDE_BACKGROUND_WAIT = 'background_wait'
/** Braid asks about a stream after 45 s without an event. */
const BACKGROUND_WAIT_EVERY_MS = 15_000
/** After the last held task ends, how long Claude has to start its own turn before the held turn settles. */
const SELF_START_GRACE_MS = 10_000
const INTERRUPT_GRACE_MS = 1_000
const CLOSE_GRACE_MS = 5_000
/** Claude's answer to a permission request that arrives while no caller turn can carry it and no policy allows it. */
const OUTSIDE_TURN_DENIAL = 'No one can answer this permission request: the request arrived outside a turn, so it was denied.'
/** How a task ends, and whether Claude then starts a turn of its own to read that: not for one it stopped itself. */
const TASK_END_STARTS_TURN: ReadonlyMap<string, boolean> = new Map([
  ['completed', true], ['failed', true], ['killed', false], ['stopped', false], ['cancelled', false],
])

interface Waiter<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
}

/** `runId` is Claude's own id for the task, which its later lines about the ended task name (`origin.runId`). */
interface HeldTask { toolUseId: string | null; taskType: string | null; runId: string | null; startedAt: number }

export class ClaudeNativeSession implements NativeSession {
  private readonly life: NativeChild
  /** Messages written but not yet `started`, `completed` or `cancelled`. */
  private readonly unstarted = new Set<string>()
  private readonly acks = new Map<string, Waiter<string>>()
  private readonly echoes = new Map<string, Waiter<void>>()
  /** Steer uuid -> the caller's control operation id. */
  private readonly steers = new Map<string, string>()
  private readonly permissions = new Map<string, { tool: string; input: Record<string, unknown> }>()
  /** The permission mode Claude last reported, and the one a plan turn replaced. */
  private permissionMode: string | null = null
  private modeBeforePlan: string | null = null
  private readonly queue: Record<string, unknown>[] = []
  private readonly readers: Waiter<Record<string, unknown>>[] = []
  private turnCommands: Set<string> | null = null
  /** A `result` has settled the active turn; nothing more may be written into it. */
  private turnSettling = false
  private lastMessageUuid: string | null = null
  private buffer = ''
  private abortInFlight: Promise<void> | null = null
  /** Claude ended the last turn, with an answer or an error; after a turn it did not end, what its session holds is unknown. */
  private turnEnded = false
  /** Claude said something in this session: its transcript then holds the turn that asked for it. */
  private answered = false
  /**
   * Background tasks (`run_in_background`) the active turn started that have not ended, by `task_id`. When one ends
   * Claude starts a turn on its own; held open, that turn is part of the caller's turn instead of output nobody
   * reads that moves the session past the boundary the caller recorded.
   */
  private readonly heldTasks = new Map<string, HeldTask>()
  /** `runId` of each held task that ended and that Claude has not read yet: it still starts a turn for each. */
  private readonly unreadEnds = new Set<string>()
  /** Claude is idle after a `result` the turn did not settle on because of `heldTasks` or `unreadEnds`. */
  private holding = false
  /** The operator's hold limit passed: the next idle point settles the turn whatever still runs. */
  private holdExpired = false
  private holdTimer: ReturnType<typeof setTimeout> | undefined
  private waitTimer: ReturnType<typeof setTimeout> | undefined
  private graceTimer: ReturnType<typeof setTimeout> | undefined
  /** Who answers a prompt outside a turn: the policy of the turn that ran last. */
  private interactionPolicy: InteractionPolicy = 'interactive'

  constructor(
    spawned: Awaited<ReturnType<Spawner>>,
    readonly capabilities: AgentEnvironmentCapabilities,
    private readonly sessionId: string,
    private readonly ackTimeoutMs: number,
    cleanup: () => void | Promise<void>,
    readonly outputSchemaDigest?: string,
    /** The operator's longest hold for background tasks; absent, a turn stays open as long as they run. */
    private readonly backgroundHoldMs?: number,
  ) {
    this.life = new NativeChild(spawned, {
      names: { process: 'claude', session: 'claude native session' },
      onStdout: (chunk) => this.consume(chunk),
      onEnd: (error) => {
        for (const waiters of [this.readers.splice(0), [...this.acks.values()], [...this.echoes.values()]])
          for (const waiter of waiters) waiter.reject(error)
        this.acks.clear()
        this.echoes.clear()
        this.permissions.clear()
      },
      cleanup,
    })
  }

  providerSessionId(): string { return this.sessionId }
  isClosed(): boolean { return this.life.closed }
  lastTurnEnded(): boolean { return !this.life.closed && !this.turnCommands && this.turnEnded && !!this.lastMessageUuid }
  hasHistory(): boolean { return this.answered }
  onClose(listener: (reason: Error) => void): () => void { return this.life.onClose(listener) }
  whenClosed(): Promise<void> { return this.life.whenClosed() }
  leftBehind(): boolean { return this.life.leftBehind() }

  async *turn(prompt: string, signal: AbortSignal, _toolChoice?: 'none', options: NativeTurnOptions = {}): AsyncIterable<unknown> {
    if (this.life.closed) throw new BackendError('claude native session is closed', 'upstream')
    if (this.turnCommands) throw new BackendError('claude native session already has an active turn', 'upstream')
    const images = await Promise.all((options.images ?? []).map(async (image) => ({
      type: 'image', source: { type: 'base64', media_type: image.mediaType, data: (await readFile(image.path)).toString('base64') },
    })))
    if (this.turnCommands) throw new BackendError('claude native session already has an active turn', 'upstream')
    await this.enterPermissionMode(options.permissionMode === 'plan')
    const commands = new Set<string>()
    this.turnCommands = commands
    this.turnSettling = false
    this.turnEnded = false
    this.interactionPolicy = options.interactionPolicy ?? 'interactive'
    this.endHold()
    const onAbort = (): void => { void this.abort().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      this.writeUser(randomUUID(), prompt, images)
      while (true) {
        const event = await this.next(signal)
        yield event
        if (event.type === CLAUDE_TURN_SETTLED) return
      }
    } catch (error) {
      if (signal.aborted) await this.abort()
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.turnCommands === commands) {
        this.turnCommands = null
        this.endHold()
      }
      this.queue.length = 0
    }
  }

  /**
   * Resolves once Claude has queued the message. When Claude applies it, the
   * turn carries a raw `{ type: 'steer', operationId, state: 'applied' }`.
   * A turn that just settled takes no more input: that refusal says nothing was sent.
   */
  async steer(prompt: string, operationId?: string): Promise<void> {
    if (this.life.closed || !this.turnCommands || this.turnSettling)
      throw new BackendError('claude native session has no running turn to steer', 'upstream', undefined, { providerDispatch: 'not_started' })
    const uuid = randomUUID()
    if (operationId) this.steers.set(uuid, operationId)
    this.writeUser(uuid, prompt)
    const state = await this.wait(this.acks, uuid, this.ackTimeoutMs).catch((error: unknown) => {
      this.unstarted.delete(uuid) // unacknowledged: effect unknown, and it must not hold the turn open
      throw error
    })
    if (state === 'cancelled') throw new BackendError('claude cancelled the steer before applying it', 'upstream')
  }

  async abort(): Promise<void> {
    if (this.life.closed) return this.life.startCleanup()
    this.abortInFlight ??= (async () => {
      const termination = this.life.terminate().catch(() => {})
      try {
        const id = `cli-bridge-interrupt-${randomUUID()}`
        this.write({ type: 'control_request', request_id: id, request: { subtype: 'interrupt' } })
        await this.wait(this.echoes, id, INTERRUPT_GRACE_MS)
      } catch {
        // The run is cancelled whatever Claude answers.
      } finally {
        await termination
        this.life.end(new Error('claude native session aborted'))
        try { await this.life.startCleanup() } finally { this.abortInFlight = null }
      }
    })()
    return this.abortInFlight
  }

  /** Answer one `can_use_tool` request; resolves when Claude echoes the answer it consumed. */
  async respondToNativeInteraction(id: string, response: Record<string, unknown>): Promise<void> {
    const pending = this.permissions.get(id)
    if (this.life.closed || !pending) throw new BackendError('Claude has no pending permission request with this id', 'capability_denied')
    const decision = claudePermissionDecision(pending, response)
    try {
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response: decision } })
      await this.wait(this.echoes, id, this.ackTimeoutMs)
    } finally {
      this.permissions.delete(id)
    }
  }

  /** The last native message id, read only between turns; it is that message's transcript entry id. */
  async contextBoundary(input: {
    runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: string
  }): Promise<NativeContextBoundaryProof | null> {
    if (!this.lastTurnEnded()) return null
    const revision = `claude:${this.sessionId}:${this.lastMessageUuid}`
    return {
      ...input,
      requestDigest: input.requestDigest as `sha256:${string}`,
      boundary: { kind: 'revision', revision: revision.length <= 512 ? revision : `id:${canonicalCandidateDigest(revision).slice(7)}` },
      observedAt: new Date().toISOString(),
    }
  }

  /** End stdin so Claude writes its transcript and exits, then stop what remains. */
  async close(): Promise<void> {
    if (!this.life.closed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_GRACE_MS)
        timer.unref?.()
        this.life.onClose(() => { clearTimeout(timer); resolve() })
        this.life.child.stdin?.end()
      })
    }
    this.life.end(new Error('claude native session closed'))
    await this.life.closing
  }

  private writeUser(uuid: string, text: string, images: readonly Record<string, unknown>[] = []): void {
    this.unstarted.add(uuid)
    this.turnCommands?.add(uuid)
    this.write({ type: 'user', uuid, session_id: this.sessionId, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text }, ...images] } })
  }

  /**
   * Plan mode is asked per turn. A plan turn remembers the mode it replaced; the next ordinary turn returns to
   * it unless Claude already left plan mode itself, which an approved plan does.
   */
  private async enterPermissionMode(plan: boolean): Promise<void> {
    if (plan === (this.permissionMode === 'plan')) return
    if (!plan && this.modeBeforePlan === null) return
    const mode = plan ? 'plan' : this.modeBeforePlan ?? 'default'
    if (plan) this.modeBeforePlan = this.permissionMode ?? 'default'
    else this.modeBeforePlan = null
    const id = `cli-bridge-mode-${randomUUID()}`
    this.write({ type: 'control_request', request_id: id, request: { subtype: 'set_permission_mode', mode } })
    await this.wait(this.echoes, id, this.ackTimeoutMs)
    this.permissionMode = mode
  }

  private write(value: Record<string, unknown>): void {
    if (!this.life.child.stdin || this.life.closed) throw new BackendError('claude stdin is closed', 'upstream')
    this.life.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  /** stdout is read on a later tick than the write, so a waiter registered after it misses nothing. */
  private wait<T>(waiters: Map<string, Waiter<T>>, id: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            waiters.delete(id)
            reject(new BackendError(`claude did not acknowledge ${id} within ${timeoutMs}ms`, 'timeout'))
          }, timeoutMs)
        : undefined
      timer?.unref?.()
      waiters.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
  }

  private settle<T>(waiters: Map<string, Waiter<T>>, id: string, value: T): void {
    const waiter = waiters.get(id)
    waiters.delete(id)
    waiter?.resolve(value)
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      let value: unknown
      try { value = line ? JSON.parse(line) : null } catch { continue }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) this.observe(value as Record<string, unknown>)
    }
  }

  /**
   * Lines are observed one at a time in stdout order, so command state at a
   * `result` reflects only lines before it: a steer started after that result
   * cannot make it settle the turn.
   */
  private observe(message: Record<string, unknown>): void {
    const { type } = message
    if ((type === 'user' || type === 'assistant') && message.isReplay !== true && typeof message.uuid === 'string')
      this.lastMessageUuid = message.uuid
    if (type === 'assistant') this.answered = true
    if (type === 'system' && typeof message.permissionMode === 'string') this.permissionMode = message.permissionMode
    const uuid = typeof message.command_uuid === 'string' ? message.command_uuid : null
    const state = typeof message.state === 'string' ? message.state : null
    if (type === 'command_lifecycle' && uuid && state) {
      if (state !== 'queued') this.unstarted.delete(uuid)
      this.settle(this.acks, uuid, state)
    }
    const request = record(message.request)
    const requestId = typeof message.request_id === 'string' ? message.request_id : null
    if (type === 'control_response') {
      const id = record(message.response)?.request_id
      if (typeof id === 'string') this.settle(this.echoes, id, undefined)
    } else if (type === 'control_request' && requestId) {
      const prompt = { tool: typeof request?.tool_name === 'string' ? request.tool_name : '', input: record(request?.input) ?? {} }
      if (request?.subtype === 'can_use_tool' && this.turnCommands && !this.turnSettling)
        this.permissions.set(requestId, prompt)
      else if (request?.subtype === 'can_use_tool') {
        // Claude started a turn of its own (a background task ended after the caller's turn). No caller reads this
        // request, and Claude would wait on it forever, so the policy answers it as it does inside a turn, and
        // without one it is denied and Claude finishes that turn.
        try {
          this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
            response: policyAllows(this.interactionPolicy, prompt.tool === CLAUDE_QUESTION_TOOL ? 'question' : 'permission')
              ? { behavior: 'allow', updatedInput: prompt.input }
              : { behavior: 'deny', message: OUTSIDE_TURN_DENIAL } } })
        } catch {
          // A closed stdin already ends Claude.
        }
      } else {
        // Claude waits on every control request; refuse the ones the bridge does not implement.
        try {
          this.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'not supported by cli-bridge' } })
        } catch {
          // A closed stdin already ends the turn.
        }
      }
    }
    const commands = this.turnCommands
    if (!commands) return
    this.enqueue(message)
    const operationId = uuid ? this.steers.get(uuid) : undefined
    if (uuid && operationId && (state === 'started' || state === 'cancelled')) {
      this.steers.delete(uuid)
      this.enqueue({ type: 'steer', operationId, commandUuid: uuid, state: state === 'started' ? 'applied' : 'cancelled' })
    }
    if (this.turnSettling) return
    this.trackBackgroundTask(message)
    // Claude is working again, on a steer or on its own after a held task ended: its next `result` decides. A
    // background subagent's own messages (`parent_tool_use_id` set) are not the main conversation working.
    const mainMessage = type === 'assistant' && (message.parent_tool_use_id === null || message.parent_tool_use_id === undefined)
    if (mainMessage || (type === 'system' && message.subtype === 'init') || (type === 'command_lifecycle' && state === 'started')) {
      this.holding = false
      clearTimeout(this.waitTimer)
      this.clearGrace()
    }
    if (type === 'result' && !this.hasUnstarted()) {
      if ((this.heldTasks.size === 0 && this.unreadEnds.size === 0) || this.holdExpired) this.settleTurn()
      else {
        this.holding = true
        this.reportWait()
        if (this.backgroundHoldMs !== undefined)
          this.holdTimer ??= this.timer(this.backgroundHoldMs, () => {
            this.holdExpired = true
            if (this.holding && !this.hasUnstarted()) this.settleTurn()
          })
      }
    }
    if (this.holding && this.heldTasks.size === 0 && !this.graceTimer)
      this.graceTimer = this.timer(SELF_START_GRACE_MS, () => {
        this.graceTimer = undefined
        if (this.holding && !this.hasUnstarted()) this.settleTurn()
      })
  }

  /**
   * Holds each background task the turn starts until Claude reports it ended. Claude 2.1.347 reports a background
   * shell or agent as `task_started` with `is_backgrounded`, its end as `task_updated`/`task_notification`, and the
   * live set as `background_tasks_changed`; then, idle, it starts a turn of its own with `system` `init`.
   *
   * Claude 2.1.358 starts one turn per ended task and names the task's `run_id` in that turn's `result`, or in the
   * `user` line when it reads the end between two tool calls of a turn already running (`origin.runId`).
   */
  private trackBackgroundTask(message: Record<string, unknown>): void {
    const origin = record(message.origin)
    if (origin?.kind === 'task-notification' && typeof origin.runId === 'string') this.unreadEnds.delete(origin.runId)
    if (message.type !== 'system') return
    const text = (value: unknown): string | null => typeof value === 'string' && value ? value : null
    const id = text(message.task_id)
    if (message.subtype === 'task_started' && id && message.is_backgrounded === true)
      this.heldTasks.set(id, { toolUseId: text(message.tool_use_id), taskType: text(message.task_type), runId: text(message.run_id), startedAt: Date.now() })
    else if (message.subtype === 'task_notification' && id) this.taskEnded(id, text(message.status) ?? 'completed', text(message.run_id))
    else if (message.subtype === 'task_updated' && id) {
      const status = text(record(message.patch)?.status)
      if (status !== null && TASK_END_STARTS_TURN.has(status)) this.taskEnded(id, status, text(message.run_id))
    } else if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
      const live = new Set(message.tasks.map((task) => record(task)?.task_id))
      // The set says that a task is over, not how; its own line, before or after, says whether Claude reads the end.
      for (const held of this.heldTasks.keys()) if (!live.has(held)) this.taskEnded(held, 'completed')
    }
  }

  private taskEnded(id: string, status: string, namedRunId: string | null = null): void {
    const held = this.heldTasks.get(id)
    this.heldTasks.delete(id)
    const runId = held ? held.runId : namedRunId
    if (!runId) return
    if (TASK_END_STARTS_TURN.get(status) === false) this.unreadEnds.delete(runId)
    else if (held) this.unreadEnds.add(runId)
  }

  /** Says that Claude is idle and the oldest background task keeps the turn open, now and until that changes. */
  private reportWait(): void {
    clearTimeout(this.waitTimer)
    const [task] = this.heldTasks.values()
    if (!this.holding || !task) return
    this.enqueue({ type: CLAUDE_BACKGROUND_WAIT, toolUseId: task.toolUseId, taskType: task.taskType, elapsedMs: Date.now() - task.startedAt })
    this.waitTimer = this.timer(BACKGROUND_WAIT_EVERY_MS, () => this.reportWait())
  }

  private hasUnstarted(): boolean {
    return [...(this.turnCommands ?? [])].some((id) => this.unstarted.has(id))
  }

  private settleTurn(): void {
    if (!this.turnCommands || this.turnSettling) return
    this.endHold()
    this.turnSettling = true
    this.turnEnded = true
    this.enqueue({ type: CLAUDE_TURN_SETTLED })
  }

  private timer(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(run, ms)
    timer.unref?.()
    return timer
  }

  private clearGrace(): void {
    clearTimeout(this.graceTimer)
    this.graceTimer = undefined
  }

  private endHold(): void {
    this.clearGrace()
    clearTimeout(this.waitTimer)
    clearTimeout(this.holdTimer)
    this.holdTimer = undefined
    this.heldTasks.clear()
    this.unreadEnds.clear()
    this.holding = false
    this.holdExpired = false
  }

  private enqueue(message: Record<string, unknown>): void {
    const reader = this.readers.shift()
    if (reader) reader.resolve(message)
    else this.queue.push(message)
  }

  private next(signal: AbortSignal): Promise<Record<string, unknown>> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    if (this.life.closed) return Promise.reject(this.life.error ?? new Error('claude process closed'))
    if (signal.aborted) return Promise.reject(new Error('claude native turn aborted'))
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.readers.indexOf(reader)
        if (index >= 0) this.readers.splice(index, 1)
        reject(new Error('claude native turn aborted'))
      }
      const reader: Waiter<Record<string, unknown>> = {
        resolve: (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        reject: (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      }
      this.readers.push(reader)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
