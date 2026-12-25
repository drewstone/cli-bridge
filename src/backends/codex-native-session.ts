/**
 * One retained Codex thread on `codex app-server --listen stdio://`, Codex's JSON-RPC server over stdio.
 * Measured on Codex 0.169.0 (https://developers.openai.com/codex/app-server):
 *
 * - `thread/start`, or `thread/resume` with a recorded thread id, opens the thread. The thread keeps any stricter profile sandbox
 *   inside the Bridge jail. Its approval policy is `untrusted`, so every approval Codex asks for (a command, a file
 *   change, an MCP tool call, which it asks as an `mcpServer/elicitation/request`) reaches the Bridge, which answers
 *   it by the turn's interaction policy.
 * - `turn/start` opens a turn; `turn/started`, `item/*`, `thread/tokenUsage/updated` and `turn/completed` report it.
 * - `turn/steer` delivers input to the running turn (its `expectedTurnId` must be that turn). Codex accepts it at
 *   once and applies it at its next model call, after the running tool call, as a `userMessage` item of the same
 *   turn whose `clientId` is the steer's `clientUserMessageId`.
 * - `turn/interrupt` stops the running turn.
 *
 * Measured on Codex 0.177.4, which needs `experimentalApi` at `initialize` for both:
 *
 * - `turn/start` takes `collaborationMode`, and the thread keeps that mode for later turns until one names another.
 *   In plan mode the model asks with `item/tool/requestUserInput` and ends its turn with a `plan` item; Codex asks
 *   nothing about the plan, so the Bridge holds the run open for the caller's decision (codex-interactions.ts).
 * - An input item `{ type: 'localImage', path }` reaches the model as an image.
 * - `skills/list` names the skills Codex finds for a working directory, with no thread and no model call. A skill
 *   runs when a turn's input carries `{ type: 'skill', name, path }` beside the text `$name ...`.
 * - `thread/compact/start` compacts the thread as a turn of its own: `turn/started`, a `contextCompaction` item,
 *   `turn/completed`.
 * - A sub-agent has a thread of its own that reports on this connection. Its approval requests name that thread,
 *   so the session answers for the sub-agents its thread started as it does for the thread itself.
 */

import { randomUUID } from 'node:crypto'
import { completeCodexLog, publicCodexStderr } from './codex-diagnostics.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import {
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import type { NativeRunnerCommand, NativeSession, NativeTurnOptions } from './types.js'
import { CODEX_IMPLEMENT_PLAN, CODEX_PLAN_REQUEST, CODEX_QUESTION_REQUEST, codexPlanDecision, codexQuestionAnswer } from './codex-interactions.js'
import { BackendError } from './types.js'
import { NativeChild } from './native-child.js'
import type { Spawner } from '../executors/types.js'

/** Bridge-made frame ending a turn; Codex never sends this type. */
export const CODEX_TURN_SETTLED = 'cli-bridge.codex.turn_settled'
/** Bridge-made frame carrying a `turn/started` or `turn/completed` of a sub-agent's own thread. */
export const CODEX_CHILD_TURN = 'cli-bridge.codex.child_turn'
/** The one command the Bridge maps itself; Codex's own terminal names it the same. */
const COMPACT_COMMAND: NativeRunnerCommand = { name: 'compact', description: 'Summarize the conversation so far to free up context', source: 'builtin' }
const DESCRIPTION_LIMIT = 1_000
/** Server requests Codex makes for an approval or an answer, answered through {@link CodexNativeSession.respondToNativeInteraction}. */
export const CODEX_APPROVAL_REQUESTS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'mcpServer/elicitation/request',
  CODEX_QUESTION_REQUEST,
])
/** A turn's whole text as `/name` or `/name arguments`. A path such as `/usr/bin/env` is not one. */
const SLASH_COMMAND = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+([\s\S]*))?$/u
/** Codex's skill scopes as the sources a command list names. */
const SKILL_SOURCES: Readonly<Record<string, NativeRunnerCommand['source']>> = { user: 'user', repo: 'project', system: 'builtin', admin: 'managed' }
type CodexSkill = NativeRunnerCommand & { path: string }
const INTERRUPT_GRACE_MS = 1_000
const CLOSE_GRACE_MS = 5_000
const MAX_LINE_CHARS = 8 * 1024 * 1024

interface Waiter<T> {
  resolve: (value: T) => void
  reject: (error: Error) => void
}

export interface CodexNativeSessionOptions {
  capabilities: AgentEnvironmentCapabilities
  cwd: string
  /** A Codex thread id to continue; null starts one. */
  resumeThreadId: string | null
  readOnly: boolean
  /** Config overrides of the thread, as dotted keys (`mcp_servers.<name>`); they add to the Codex home's config. */
  threadConfig?: Record<string, unknown>
  /** Bound on every request. */
  requestTimeoutMs: number
  cleanup: () => void | Promise<void>
}

interface TurnState {
  diagnostics: BoundedDiagnosticBuffer
  /** Codex's id for the running turn, from the `turn/start` answer or `turn/started`, whichever comes first. */
  turnId: string | null
  /**
   * The request for a Codex turn that nothing has named yet. The answer to `turn/start` is acted on after every
   * line read with it, which can be the whole turn. So the first of the answer and `turn/started` names the turn,
   * and an answer names only the turn it answers. A late answer would otherwise name a turn that is already over,
   * and the run's next turn would never settle.
   */
  starting: symbol | null
  /** Steer `clientUserMessageId` -> the caller's control operation id. */
  steers: Map<string, string>
  /** `turn/completed` has been seen; nothing more may be written into this turn. */
  settling: boolean
  /** The running Codex turn is in plan mode. */
  planning: boolean
  /** The plan that turn produced, kept until the turn completes. */
  plan: { id: string; text: string } | null
}

/** An approval Codex is waiting on: its JSON-RPC id and what it asked. */
interface PendingApproval {
  rpcId: string | number
  method: string
  params: Record<string, unknown>
}

export class CodexNativeSession implements NativeSession {
  readonly capabilities: AgentEnvironmentCapabilities
  private readonly life: NativeChild
  private buffer = ''
  private nextRequest = 1
  private readonly requests = new Map<number, Waiter<Record<string, unknown>>>()
  private threadId: string | null = null
  private turnState: TurnState | null = null
  private lastTurnId: string | null = null
  /** Codex ended the last turn, with an answer or an error; after a turn it did not end, what its thread holds is unknown. */
  private turnEnded = false
  /** Codex said or did something in this thread: its store then holds the turn that asked for it. */
  private answered = false
  /** The thread's model and effort as Codex reported them; a change of collaboration mode must name them. */
  private model: string | null = null
  private effort: string | null = null
  private mode: 'plan' | 'default' = 'default'
  private initialized = false
  /** Threads of the sub-agents this thread started. */
  private readonly children = new Set<string>()
  private readonly approvals = new Map<string, PendingApproval>()
  private readonly queue: Record<string, unknown>[] = []
  private readonly readers: Waiter<Record<string, unknown>>[] = []
  private abortInFlight: Promise<void> | null = null

  constructor(spawned: Awaited<ReturnType<Spawner>>, private readonly options: CodexNativeSessionOptions) {
    this.capabilities = options.capabilities
    this.life = new NativeChild(spawned, {
      names: { process: 'codex app-server', session: 'codex native session' },
      publicStderr: publicCodexStderr,
      onStdout: (chunk) => this.consume(chunk),
      onEnd: (error) => {
        for (const waiters of [this.readers.splice(0), [...this.requests.values()]])
          for (const waiter of waiters) waiter.reject(error)
        this.requests.clear()
        this.approvals.clear()
      },
      cleanup: options.cleanup,
    })
    this.life.child.stderr?.on('data', chunk => this.turnState?.diagnostics.append(chunk))
  }

  providerSessionId(): string | null { return this.threadId }
  /**
   * Codex core emits this INFO event only for a matching ServerModel response header.
   * The turn span alone records the configured model. Never read tool output, user text,
   * the rollout, or another turn's diagnostics as evidence that the server returned it.
   */
  confirmedModels(): string[] {
    const turn = this.turnState
    if (!this.threadId || !turn?.settling || !turn.turnId) return []
    const models = new Set<string>()
    const log = completeCodexLog(turn.diagnostics)
    if (!log) return []
    for (const line of log.split('\n')) {
      if (!line.includes('server reported model')) continue
      let event: Record<string, unknown> | undefined
      try { event = record(JSON.parse(line)) } catch { continue }
      if (event?.level !== 'INFO' || event.target !== 'codex_core::session' || !Array.isArray(event.spans)) continue
      const message = stringField(record(event.fields)?.message)
      const reported = message && /^server reported model (\S+) \(matches requested model\)$/u.exec(message)?.[1]
      if (!reported) continue
      const span = event.spans.map(record).reverse().find(s => s?.name === 'turn')
      if (span?.['thread.id'] === this.threadId && span['turn.id'] === turn.turnId && span.model === reported) {
        models.add(reported)
      }
    }
    return [...models]
  }

  isClosed(): boolean { return this.life.closed }
  lastTurnEnded(): boolean { return !this.life.closed && !this.turnState && !!this.threadId && this.turnEnded && !!this.lastTurnId }
  hasHistory(): boolean { return this.answered && !!this.threadId }
  onClose(listener: (reason: Error) => void): () => void { return this.life.onClose(listener) }
  whenClosed(): Promise<void> { return this.life.whenClosed() }
  leftBehind(): boolean { return this.life.leftBehind() }

  private async initialize(signal?: AbortSignal): Promise<void> {
    if (this.initialized) return
    await this.call('initialize', { clientInfo: { name: 'cli-bridge', title: 'CLI Bridge', version: '0.4.0' },
      capabilities: { experimentalApi: true } }, 'initialization', signal)
    this.write({ method: 'initialized', params: {} })
    this.initialized = true
  }

  /** The enabled skills Codex finds for this working directory. It needs no thread and calls no model. */
  private async skills(signal?: AbortSignal): Promise<CodexSkill[]> {
    const listed = await this.call('skills/list', { cwds: [this.options.cwd] }, 'skills list', signal)
    const entries = Array.isArray(listed.data) ? listed.data.map(record) : []
    return entries.flatMap((entry) => Array.isArray(entry?.skills) ? entry.skills.map(record) : []).flatMap((skill) => {
      const name = stringField(skill?.name), path = stringField(skill?.path)
      if (!name || !path || skill?.enabled === false) return []
      const description = stringField(skill?.description)?.slice(0, DESCRIPTION_LIMIT)
      const source = typeof skill?.pluginId === 'string' ? 'plugin' as const : SKILL_SOURCES[stringField(skill?.scope) ?? '']
      return [{ name, path, ...(description ? { description } : {}), ...(source ? { source } : {}) }]
    })
  }

  /**
   * The commands a turn runs by starting its text with `/name`: the compaction the Bridge maps to
   * `thread/compact/start`, and Codex's enabled skills. Codex has no list of its terminal's other slash commands,
   * and they are the terminal's own, so none is named here.
   */
  async commands(signal?: AbortSignal): Promise<NativeRunnerCommand[]> {
    await this.initialize(signal)
    const out = new Map<string, NativeRunnerCommand>([[COMPACT_COMMAND.name, COMPACT_COMMAND]])
    // Codex lists the nearest scope first; the first skill of a name is the one a mention runs.
    for (const { path: _path, ...skill } of await this.skills(signal)) if (!out.has(skill.name)) out.set(skill.name, skill)
    return [...out.values()]
  }

  /** What a turn whose text is `/name args` runs: the compaction, or a skill by its name. Any other text is a prompt as written. */
  private async slash(prompt: string, signal: AbortSignal): Promise<'compact' | Record<string, unknown>[] | null> {
    const match = SLASH_COMMAND.exec(prompt.trim())
    if (!match) return null
    const name = match[1] ?? '', rest = match[2]?.trim()
    if (name === COMPACT_COMMAND.name) return rest ? null : 'compact'
    const skill = (await this.skills(signal)).find((entry) => entry.name === name)
    return skill ? [{ type: 'skill', name: skill.name, path: skill.path }, ...textInput(`$${skill.name}${rest ? ` ${rest}` : ''}`)] : null
  }

  /** Initialize the server, then start a thread or resume the recorded one; an unknown id is refused, never replaced. */
  async start(signal?: AbortSignal): Promise<void> {
    await this.initialize(signal)
    const { cwd, resumeThreadId } = this.options
    const thread = { cwd, approvalPolicy: 'untrusted', sandbox: this.options.readOnly ? 'read-only' : 'danger-full-access',
      ...(this.options.threadConfig ? { config: this.options.threadConfig } : {}) }
    const opened = resumeThreadId
      ? await this.call('thread/resume', { threadId: resumeThreadId, ...thread, excludeTurns: true }, 'thread resume', signal)
      : await this.call('thread/start', { ...thread, ephemeral: false }, 'thread start', signal)
    const id = record(opened.thread)?.id
    if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(id) || (resumeThreadId && id !== resumeThreadId))
      throw new BackendError(resumeThreadId ? 'Codex resumed a different thread' : 'Codex started a thread without an id', 'upstream')
    this.threadId = id
    this.model = stringField(opened.model)
    this.effort = stringField(opened.reasoningEffort)
    // A thread its user left planning stays in plan mode until a turn says otherwise.
    if (record(opened.collaborationMode)?.mode === 'plan') this.mode = 'plan'
  }

  async *turn(prompt: string, signal: AbortSignal, _toolChoice?: 'none', options?: NativeTurnOptions): AsyncIterable<unknown> {
    if (this.life.closed || !this.threadId) throw new BackendError('codex native session is closed', 'upstream')
    if (this.turnState) throw new BackendError('codex native session already has an active turn', 'upstream')
    const mode = options?.permissionMode === 'plan' ? 'plan' : 'default'
    const state: TurnState = { turnId: null, starting: null, steers: new Map(), settling: false, diagnostics: new BoundedDiagnosticBuffer(),
      planning: mode === 'plan', plan: null }
    this.turnState = state
    this.turnEnded = false
    const onAbort = (): void => { void this.abort().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const images = (options?.images ?? []).map((image) => ({ type: 'localImage', path: image.path }))
      const slash = await this.slash(prompt, signal)
      if (slash === 'compact' && images.length === 0) {
        // Codex compacts as a turn of its own, which its `turn/started` names; the thread's mode is not touched.
        state.planning = false
        state.starting = Symbol('turn')
        await this.call('thread/compact/start', { threadId: this.threadId }, 'compaction', signal)
      } else {
        const input = [...(Array.isArray(slash) ? slash : textInput(prompt)), ...images]
        const asked = (state.starting = Symbol('turn'))
        const started = await this.call('turn/start', { threadId: this.threadId, input, ...this.collaboration(mode) }, 'turn start', signal)
        this.mode = mode
        nameTurn(state, stringField(record(started.turn)?.id), asked)
      }
      while (true) {
        const event = await this.next(signal)
        yield event
        if (event.type === CODEX_TURN_SETTLED) return
      }
    } catch (error) {
      if (signal.aborted) await this.abort()
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.turnState === state) this.turnState = null
      this.queue.length = 0
    }
  }

  /**
   * Resolves once Codex has taken the input into the running turn. The turn then carries a raw
   * `{ type: 'steer', operationId, state: 'applied' }` when its `userMessage` item appears.
   */
  async steer(prompt: string, operationId?: string): Promise<void> {
    const state = this.turnState
    if (this.life.closed || !this.threadId || !state?.turnId || state.settling)
      throw new BackendError('codex native session has no running turn to steer', 'upstream')
    const clientId = `cli-bridge-steer-${randomUUID()}`
    if (operationId) state.steers.set(clientId, operationId)
    try {
      await this.call('turn/steer', { threadId: this.threadId, expectedTurnId: state.turnId, clientUserMessageId: clientId,
        input: textInput(prompt) }, 'steer')
    } catch (error) {
      // Refused: the input never entered the turn.
      state.steers.delete(clientId)
      throw error
    }
  }

  async abort(): Promise<void> {
    if (this.life.closed) return this.life.startCleanup()
    this.abortInFlight ??= (async () => {
      const turnId = this.turnState?.turnId
      try {
        if (this.threadId && turnId) await this.call('turn/interrupt', { threadId: this.threadId, turnId }, 'interrupt', undefined, INTERRUPT_GRACE_MS)
      } catch {
        // The run is cancelled whatever Codex answers.
      } finally {
        await this.life.terminate().catch(() => {})
        this.life.end(new Error('codex native session aborted'))
        try { await this.life.startCleanup() } finally { this.abortInFlight = null }
      }
    })()
    return this.abortInFlight
  }

  /** Answer one pending request: an approval (`allow_once` accepts it, anything else declines it), a question, or a plan decision. */
  async respondToNativeInteraction(id: string, response: Record<string, unknown>): Promise<void> {
    const approval = this.approvals.get(id)
    if (this.life.closed || !approval) throw new BackendError('Codex has no pending approval with this id', 'capability_denied')
    this.approvals.delete(id)
    if (approval.method === CODEX_PLAN_REQUEST) return this.decidePlan(codexPlanDecision(response))
    this.write({ id: approval.rpcId, result: approval.method === CODEX_QUESTION_REQUEST
      ? codexQuestionAnswer(approval.params, response) : approvalAnswer(approval, response.value === 'allow_once') })
  }

  /**
   * The mode parameter of a turn. Codex keeps a thread's mode until a turn names another, so a turn names it only
   * when it differs from the thread's: a thread never asked to plan never sends the parameter.
   */
  private collaboration(mode: 'plan' | 'default'): Record<string, unknown> {
    if (mode === this.mode) return {}
    if (!this.model) throw new BackendError('Codex did not name the thread model, which a change of collaboration mode needs', 'upstream')
    return { collaborationMode: { mode, settings: { model: this.model, reasoning_effort: this.effort, developer_instructions: null } } }
  }

  /** The planning turn is over and Codex waits for nothing: the Bridge's own request keeps the run open for the decision. */
  private holdForPlan(state: TurnState, plan: { id: string; text: string }): void {
    const id = `plan:${plan.id}`
    const params = { threadId: this.threadId, itemId: plan.id, plan: plan.text }
    state.turnId = null
    this.approvals.set(id, { rpcId: id, method: CODEX_PLAN_REQUEST, params })
    this.enqueue({ id, method: CODEX_PLAN_REQUEST, params })
  }

  /**
   * Act on a plan decision as Codex's own terminal does: an approved plan is implemented by a turn outside plan
   * mode, feedback is the next planning turn, and a refusal without feedback ends the run with the thread still planning.
   */
  private async decidePlan(decision: { approved: boolean; feedback: string }): Promise<void> {
    const state = this.turnState
    if (!state || state.settling || !this.threadId) throw new BackendError('Codex has no plan waiting for a decision', 'capability_denied')
    const settle = (): void => { state.settling = true; this.turnEnded = true; this.enqueue({ type: CODEX_TURN_SETTLED }) }
    if (!decision.approved && !decision.feedback) return settle()
    const mode = decision.approved ? 'default' : 'plan'
    state.planning = !decision.approved
    const asked = (state.starting = Symbol('turn'))
    try {
      const started = await this.call('turn/start', { threadId: this.threadId,
        input: textInput(decision.approved ? CODEX_IMPLEMENT_PLAN : decision.feedback), ...this.collaboration(mode) }, 'turn start')
      this.mode = mode
      nameTurn(state, stringField(record(started.turn)?.id), asked)
    } catch (error) {
      // No turn is left to wait for, so the run ends with the refusal.
      this.enqueue({ method: 'error', params: { willRetry: false, error: { message: error instanceof Error ? error.message : String(error) } } })
      settle()
      throw error
    }
  }

  /** The last completed Codex turn id, read only between turns. */
  async contextBoundary(input: {
    runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: string
  }): Promise<NativeContextBoundaryProof | null> {
    if (!this.lastTurnEnded()) return null
    const revision = `codex:${this.threadId}:${this.lastTurnId}`
    return {
      ...input,
      requestDigest: input.requestDigest as `sha256:${string}`,
      boundary: { kind: 'revision', revision: revision.length <= 512 ? revision : `id:${canonicalCandidateDigest(revision).slice(7)}` },
      observedAt: new Date().toISOString(),
    }
  }

  /** End stdin so the server flushes its thread and exits, then stop what remains. */
  async close(): Promise<void> {
    if (!this.life.closed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_GRACE_MS)
        timer.unref?.()
        this.life.onClose(() => { clearTimeout(timer); resolve() })
        this.life.child.stdin?.end()
      })
    }
    this.life.end(new Error('codex native session closed'))
    await this.life.closing
  }

  /** One JSON-RPC request; Codex's error answer is a typed failure naming the operation. */
  private call(method: string, params: Record<string, unknown>, operation: string, signal?: AbortSignal,
    timeoutMs = this.options.requestTimeoutMs): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(new BackendError(`codex ${operation} was cancelled`, 'aborted'))
    const id = this.nextRequest++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.requests.delete(id)
      }
      const onAbort = (): void => { finish(); reject(new BackendError(`codex ${operation} was cancelled`, 'aborted')) }
      const timer = timeoutMs > 0
        ? setTimeout(() => { finish(); reject(new BackendError(`Codex did not answer the ${operation} within ${timeoutMs}ms`, 'timeout')) }, timeoutMs)
        : undefined
      timer?.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.requests.set(id, {
        resolve: (value) => { finish(); resolve(value) },
        reject: (error) => { finish(); reject(error) },
      })
      try {
        this.write({ id, method, params })
      } catch (error) {
        finish()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }).catch((error: unknown) => {
      const native = record((error as { native?: unknown } | null)?.native)
      if (!native) throw error
      const message = typeof native.message === 'string' ? `: ${native.message.slice(0, 300)}` : ''
      throw new BackendError(`Codex refused the ${operation} (JSON-RPC ${String(native.code ?? 'error')})${message}`, 'upstream')
    })
  }

  private write(value: Record<string, unknown>): void {
    if (!this.life.child.stdin || this.life.closed) throw new BackendError('codex app-server stdin is closed', 'upstream')
    this.life.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > MAX_LINE_CHARS && !this.buffer.includes('\n')) {
      this.buffer = ''
      this.life.end(new Error('codex app-server sent a line over the Bridge bound'))
      return
    }
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      let value: unknown
      try { value = line ? JSON.parse(line) : null } catch { continue }
      const message = record(value)
      if (message) this.observe(message)
    }
  }

  /** Messages are observed one at a time in stdout order, so turn state at `turn/completed` reflects only what came before. */
  private observe(message: Record<string, unknown>): void {
    const method = typeof message.method === 'string' ? message.method : null
    const rpcId = typeof message.id === 'number' || typeof message.id === 'string' ? message.id : null
    if (!method && typeof rpcId === 'number') {
      const waiter = this.requests.get(rpcId)
      const error = record(message.error)
      if (error) waiter?.reject(Object.assign(new Error('codex JSON-RPC error'), { native: error }))
      else waiter?.resolve(record(message.result) ?? {})
      return
    }
    if (!method) return
    const params = record(message.params) ?? {}
    const state = this.turnState
    if (rpcId !== null) {
      // Codex waits on every server request. An approval of the running turn, or of a sub-agent this thread
      // started, goes to the Bridge; the rest are refused.
      const ours = params.threadId === this.threadId || (typeof params.threadId === 'string' && this.children.has(params.threadId))
      if (state && !state.settling && CODEX_APPROVAL_REQUESTS.has(method) && ours) {
        this.approvals.set(String(rpcId), { rpcId, method, params })
        this.enqueue(message)
        return
      }
      try {
        this.write({ id: rpcId, error: { code: -32601, message: `${method} is not supported by cli-bridge` } })
      } catch {
        // A closed stdin already ends the turn.
      }
      if (state && !state.settling) this.enqueue({ type: 'warning', code: 'unsupported_interaction', method })
      return
    }
    const threadId = params.threadId ?? record(params.thread)?.id
    if (threadId !== undefined && threadId !== this.threadId) {
      // A sub-agent's thread: only its turn boundaries reach the run, as the life of that child task.
      if (state && !state.settling && typeof threadId === 'string' && this.children.has(threadId) && (method === 'turn/started' || method === 'turn/completed'))
        this.enqueue({ type: CODEX_CHILD_TURN, method, params })
      return
    }
    const turnId = stringField(params.turnId) ?? stringField(record(params.turn)?.id)
    if (method === 'turn/completed' && turnId) this.lastTurnId = turnId
    if (!state || state.settling) return
    if (method === 'turn/started') nameTurn(state, turnId)
    this.enqueue(message)
    const item = record(params.item)
    if (method.startsWith('item/') && item?.type !== 'userMessage') this.answered = true
    if (method === 'item/started' && item?.type === 'userMessage' && typeof item.clientId === 'string') {
      const operationId = state.steers.get(item.clientId)
      state.steers.delete(item.clientId)
      if (operationId) this.enqueue({ type: 'steer', operationId, clientUserMessageId: item.clientId, state: 'applied' })
    }
    if (item?.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') this.children.add(item.agentThreadId)
    if (item?.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds))
      for (const child of item.receiverThreadIds) if (typeof child === 'string') this.children.add(child)
    if (method === 'item/completed' && item?.type === 'plan' && state.planning && typeof item.id === 'string')
      state.plan = { id: item.id, text: typeof item.text === 'string' ? item.text : '' }
    if (method === 'turn/completed' && (!state.turnId || state.turnId === turnId)) {
      const plan = record(params.turn)?.status === 'completed' ? state.plan : null
      state.plan = null
      if (plan) return this.holdForPlan(state, plan)
      state.settling = true
      this.turnEnded = true
      this.enqueue({ type: CODEX_TURN_SETTLED })
    }
  }

  private enqueue(message: Record<string, unknown>): void {
    const reader = this.readers.shift()
    if (reader) reader.resolve(message)
    else this.queue.push(message)
  }

  private next(signal: AbortSignal): Promise<Record<string, unknown>> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    if (this.life.closed) return Promise.reject(this.life.error ?? new Error('codex app-server process closed'))
    if (signal.aborted) return Promise.reject(new Error('codex native turn aborted'))
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.readers.indexOf(reader)
        if (index >= 0) this.readers.splice(index, 1)
        reject(new Error('codex native turn aborted'))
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

/** Name the Codex turn that was asked for, once; an answer (`asked`) names only its own turn (see {@link TurnState.starting}). */
function nameTurn(state: TurnState, turnId: string | null, asked?: symbol): void {
  if (!state.starting || !turnId || (asked && asked !== state.starting)) return
  state.turnId = turnId
  state.starting = null
}

/** The answer Codex expects for one approval: accept it, or decline it. */
function approvalAnswer(approval: PendingApproval, allowed: boolean): Record<string, unknown> {
  if (approval.method === 'mcpServer/elicitation/request')
    return allowed ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null }
  if (allowed) return { decision: 'accept' }
  // A command approval lists the decisions it takes; decline when offered, else cancel.
  const offered = approval.params.availableDecisions
  return { decision: !Array.isArray(offered) || offered.includes('decline') ? 'decline' : 'cancel' }
}

/** Whether an elicitation is Codex asking approval for an MCP tool call, rather than an MCP server's own form. */
export function isCodexToolApproval(params: Record<string, unknown>): boolean {
  return record(params._meta)?.codex_approval_kind === 'mcp_tool_call'
}

function textInput(text: string): Record<string, unknown>[] {
  return [{ type: 'text', text, text_elements: [] }]
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
