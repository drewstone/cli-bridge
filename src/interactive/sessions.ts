/**
 * Retained interactive sessions: one runner in one pseudo-terminal, owned by the Bridge process.
 *
 * A session starts once, outlives every client, and ends when its runner exits or it is stopped.
 * Attach, detach and reattach only change who is reading. Writes (attach, input, resize, prompt,
 * stop) carry the current control claim for the exact process, so a coordinator that lost its claim
 * cannot type into a session another one now holds.
 *
 * Sessions are kept in memory. A Bridge restart ends its runners; their own session records survive.
 */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  type RuntimeEventEnvelope,
  type TerminalOutputEvent,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import {
  type AgentInteractiveSessionControlClaim,
  type AgentInteractiveSessionControlClaimAcknowledgement,
  type AgentInteractiveSessionControlClaimRequest,
  type AgentInteractiveSessionPromptAcknowledgement,
  type AgentInteractiveSessionPromptCommand,
  type AgentInteractiveSessionRef,
  type AgentInteractiveSessionStart,
  type AgentInteractiveSessionStatus,
  type AgentInteractiveSessionStopAcknowledgement,
  type AgentInteractiveSessionStopCommand,
  type TerminalDetachAck,
  type TerminalSessionRef,
  AgentInteractiveSessionControlClaimAcknowledgementSchema,
  AgentInteractiveSessionPromptAcknowledgementSchema,
  AgentInteractiveSessionRefSchema,
  AgentInteractiveSessionStatusSchema,
  AgentInteractiveSessionStopAcknowledgementSchema,
  TerminalSessionRefSchema,
  agentInteractiveSessionRefMatchesStart,
  exactAgentInteractiveSessionStart,
} from '@tangle-network/agent-interface/environment-provider'
import type { Config } from '../config.js'
import { BRIDGE_HOLDER, buildControlClaim, buildPreparationReceipt } from './identity.js'
import { InteractiveLaunchRefused, interactiveEnvironment, resolveInteractiveLaunch, type InteractiveLaunch } from './launch.js'
import { ObserverCursorEvicted, SessionObserver } from './observer.js'
import { resolveExecutable, spawnPty, type Pty } from './pty.js'
import { TerminalCursorEvicted, TerminalLog } from './terminal-log.js'

const DEFAULT_COLS = 120
const DEFAULT_ROWS = 36
const MAX_RUNNING = 16
/** A stop request answers within this long; a runner still leaving by then is acknowledged as `stop_requested`. */
const STOP_REPLY_MS = 5_000
/** After SIGTERM a runner has this long to leave by itself. One runner needed 9 s after a single turn, and a launcher
 *  around a runner (one that hands it a credential and removes it afterwards) cleans up only if it is not killed. */
const STOP_GRACE_MS = 30_000
/** The Bridge's own shutdown has five seconds in all, so it waits less than that for its terminals. */
const SHUTDOWN_WAIT_MS = 3_000
/** A handle description is good for this long; attach again to refresh it. */
const TERMINAL_REF_TTL_MS = 24 * 60 * 60 * 1000
const UNOPENED_CONNECTION_MS = 60_000
const PROMPT_ENTER_MS = 150
/** Long enough that the runner sees two sizes, so it redraws twice and ends at the right one. */
const REDRAW_MS = 250
const MAX_OPERATIONS = 1_024

export class InteractiveError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 410 | 500 | 503, readonly code: string) {
    super(message)
  }
}

interface Connection {
  createdAt: number
  streams: number
  abort: AbortController
}

interface Session {
  sessionId: string
  start: AgentInteractiveSessionStart
  ref: AgentInteractiveSessionRef
  refDigest: string
  control: AgentInteractiveSessionControlClaim
  launch: InteractiveLaunch
  cwd: string
  pty: Pty
  log: TerminalLog
  observer: SessionObserver
  createdAt: Date
  lastActivityAt: Date
  connections: Map<string, Connection>
  /** A terminal stream has been opened before, so the next cursorless one is a reattach. */
  streamed: boolean
  stopRequested: boolean
  /** The one stop sequence of this session, shared by every caller that asks it to stop. */
  stopping?: Promise<void>
  exit?: { endedAt: Date; reason: 'exited' | 'stopped'; exitCode?: number; exitSignal?: string }
  /** Prompt deliveries in order: a paste and its Enter are never split by the next prompt. */
  typing: Promise<void>
  /** Mutations already applied, by operation id: a retry is answered, never applied twice. */
  operations: Map<string, { requestDigest: string; acknowledgement: unknown }>
}

export type InteractiveStartData =
  | { state: 'running'; ref: AgentInteractiveSessionRef; control: AgentInteractiveSessionControlClaim; streamUrl: string }
  | (Extract<AgentInteractiveSessionStatus, { state: 'exited' }> & { control: AgentInteractiveSessionControlClaim })

export class InteractiveSessions {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly config: Config, private readonly defaultCwd: string) {}

  start(sessionId: string, body: unknown): InteractiveStartData {
    let request: AgentInteractiveSessionStart
    try {
      request = exactAgentInteractiveSessionStart(body as AgentInteractiveSessionStart)
    } catch (error) {
      throw new InteractiveError(reason(error), 400, 'invalid_start')
    }
    if (request.run.sessionId !== sessionId) {
      throw new InteractiveError('the start request names a different session than the path', 400, 'invalid_start')
    }
    const existing = this.sessions.get(sessionId)
    if (existing) {
      // The same start replays to the same process, running or not.
      if (existing.start.run.runId === request.run.runId && existing.start.run.requestDigest === request.run.requestDigest) {
        return this.startData(existing)
      }
      if (!existing.exit) throw new InteractiveError(`session ${JSON.stringify(sessionId)} is running a different start`, 409, 'session_running')
    }
    if ([...this.sessions.values()].filter((session) => !session.exit).length >= MAX_RUNNING) {
      throw new InteractiveError(`this Bridge already runs ${MAX_RUNNING} terminal sessions`, 409, 'session_limit')
    }

    const cwd = resolve(request.cwd ?? this.defaultCwd)
    try {
      if (!statSync(cwd).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new InteractiveError(`working directory ${JSON.stringify(cwd)} is not a directory`, 400, 'invalid_cwd')
    }
    let launch: InteractiveLaunch
    try {
      launch = resolveInteractiveLaunch(this.config, request.profile, request.initialPrompt)
    } catch (error) {
      if (error instanceof InteractiveLaunchRefused) throw new InteractiveError(error.message, 400, 'unsupported_start')
      throw error
    }
    const env = interactiveEnvironment()
    const command = resolveExecutable(launch.command, env.PATH)
    if (!command) {
      throw new InteractiveError(`binary ${JSON.stringify(launch.command)} for ${launch.runner} is not installed on this Bridge's PATH`, 503, 'runner_missing')
    }

    const now = new Date()
    const incarnationId = `interactive-${randomUUID()}`
    const ref = AgentInteractiveSessionRefSchema.parse({
      run: request.run,
      preparationReceipt: buildPreparationReceipt({
        run: request.run, incarnationId, runner: launch.runner, profile: request.profile,
        ...(launch.model ? { model: launch.model } : {}), nowMs: now.getTime(),
      }),
      incarnationId,
      startedAt: now.toISOString(),
    })
    if (!agentInteractiveSessionRefMatchesStart(request, ref)) {
      throw new InteractiveError('the Bridge built a session reference that does not match its start request', 500, 'internal')
    }
    const cols = request.cols ?? DEFAULT_COLS
    const rows = request.rows ?? DEFAULT_ROWS
    let pty: Pty | undefined
    const log = new TerminalLog({ cols, rows }, (data) => pty?.write(data))
    try {
      pty = spawnPty({ command, args: launch.args, cwd, env, cols, rows, onData: (chunk) => log.append(chunk) })
    } catch (error) {
      throw new InteractiveError(reason(error), 503, 'terminal_unavailable')
    }
    const observer = new SessionObserver({
      runId: request.run.runId, runner: launch.runner, cwd, startedAtMs: now.getTime(), env,
      ...(launch.nativeSessionId ? { nativeSessionId: launch.nativeSessionId } : {}),
      lastOutputAt: () => log.lastOutputAt,
    })
    const session: Session = {
      sessionId, start: request, ref, refDigest: canonicalCandidateDigest(ref),
      control: buildControlClaim(ref, now.getTime(), { generation: 1, holderId: BRIDGE_HOLDER, leaseId: `interactive-control:${incarnationId}:1` }),
      launch, cwd, pty, log, observer, createdAt: now, lastActivityAt: now,
      connections: new Map(), streamed: false, stopRequested: false, typing: Promise.resolve(), operations: new Map(),
    }
    this.sessions.set(sessionId, session)
    observer.start()
    void pty.exited.then((exit) => {
      session.exit = { endedAt: new Date(), reason: session.stopRequested ? 'stopped' : 'exited', ...exit }
      log.end(exit)
      void observer.finish({ ...exit, stopped: session.stopRequested })
    })
    return this.startData(session)
  }

  status(sessionId: string): AgentInteractiveSessionStatus {
    return this.statusOf(this.require(sessionId))
  }

  list(): AgentInteractiveSessionStatus[] {
    return [...this.sessions.values()].map((session) => this.statusOf(session))
  }

  claimControl(sessionId: string, request: AgentInteractiveSessionControlClaimRequest): AgentInteractiveSessionControlClaimAcknowledgement {
    const session = this.require(sessionId)
    this.requireRef(session, request.ref)
    const base = { operationId: request.operationId, requestDigest: request.requestDigest, ref: session.ref }
    const replayed = this.replay<AgentInteractiveSessionControlClaimAcknowledgement>(session, request.operationId, request.requestDigest)
    if (replayed === 'conflict') {
      return AgentInteractiveSessionControlClaimAcknowledgementSchema.parse({ ...base, status: 'conflict', conflictReason: 'operation_reuse',
        currentGeneration: session.control.generation, existingRequestDigest: session.operations.get(request.operationId)!.requestDigest })
    }
    if (replayed) return { ...replayed, status: 'replayed' }
    if (request.expectedGeneration !== session.control.generation) {
      return AgentInteractiveSessionControlClaimAcknowledgementSchema.parse({ ...base, status: 'conflict', conflictReason: 'generation_mismatch',
        currentGeneration: session.control.generation })
    }
    const generation = session.control.generation + 1
    session.control = buildControlClaim(session.ref, Date.now(), {
      generation, holderId: request.holderId, leaseId: `interactive-control:${session.ref.incarnationId}:${generation}` })
    const acknowledgement = AgentInteractiveSessionControlClaimAcknowledgementSchema.parse({ ...base, status: 'accepted', control: session.control })
    this.remember(session, request.operationId, request.requestDigest, acknowledgement)
    return acknowledgement
  }

  validateControl(sessionId: string, ref: AgentInteractiveSessionRef, control: AgentInteractiveSessionControlClaim): void {
    const session = this.require(sessionId)
    this.requireRef(session, ref)
    this.requireControl(session, control)
  }

  attach(sessionId: string, input: { ref: AgentInteractiveSessionRef; control: AgentInteractiveSessionControlClaim; cols?: number; rows?: number }): {
    status: 'attached' | 'reattached'; mode: 'attach'; ref: TerminalSessionRef; attachCount: number
    cursors: { earliest: number; latest: number }; control: AgentInteractiveSessionControlClaim
  } {
    const session = this.require(sessionId)
    this.requireRef(session, input.ref)
    this.requireControl(session, input.control)
    const now = Date.now()
    for (const [id, connection] of session.connections) {
      if (connection.streams === 0 && now - connection.createdAt > UNOPENED_CONNECTION_MS) session.connections.delete(id)
    }
    const connectionId = `connection-${randomUUID()}`
    session.connections.set(connectionId, { createdAt: now, streams: 0, abort: new AbortController() })
    const size = session.log.dimensions
    const cols = input.cols ?? size.cols
    const rows = input.rows ?? size.rows
    if (!session.exit && (cols !== size.cols || rows !== size.rows)) this.applySize(session, cols, rows)
    return {
      status: session.streamed ? 'reattached' : 'attached',
      mode: 'attach',
      ref: this.terminalRef(session, connectionId),
      attachCount: session.connections.size,
      cursors: session.log.cursors(),
      control: session.control,
    }
  }

  /**
   * Terminal frames for one attached connection. The connection and the cursor are checked here, before
   * any frame, so a refusal is an HTTP answer. Ending the read only detaches this reader.
   */
  terminalEvents(sessionId: string, connectionId: string, since: number | undefined, signal: AbortSignal): AsyncGenerator<TerminalOutputEvent> {
    const session = this.require(sessionId)
    const connection = session.connections.get(connectionId)
    if (!connection) throw new InteractiveError('this connection is not attached; attach again', 404, 'unknown_connection')
    try {
      session.log.assertCursor(since)
    } catch (error) {
      if (error instanceof TerminalCursorEvicted) throw new InteractiveError(`${error.message}; reconnect without a cursor`, 410, 'cursor_evicted')
      throw error
    }
    // A fresh terminal replays the retained output; the runner then redraws for its size.
    const reattach = since === undefined && session.streamed && !session.exit
    connection.streams += 1
    session.streamed = true
    return this.terminalFrames(session, connectionId, connection, since, signal, reattach)
  }

  private async *terminalFrames(
    session: Session, connectionId: string, connection: Connection, since: number | undefined, signal: AbortSignal, reattach: boolean,
  ): AsyncGenerator<TerminalOutputEvent> {
    try {
      if (reattach) this.redraw(session)
      yield* session.log.read(since, AbortSignal.any([signal, connection.abort.signal]))
    } finally {
      connection.streams -= 1
      if (connection.streams === 0) session.connections.delete(connectionId)
    }
  }

  input(sessionId: string, input: { connectionId: string; control: AgentInteractiveSessionControlClaim; data: string }): void {
    const session = this.writable(sessionId, input.connectionId, input.control)
    session.pty.write(input.data)
    session.lastActivityAt = new Date()
  }

  resize(
    sessionId: string,
    input: { connectionId: string; control: AgentInteractiveSessionControlClaim; cols: number; rows: number },
  ): { cols: number; rows: number } {
    const session = this.writable(sessionId, input.connectionId, input.control)
    this.applySize(session, input.cols, input.rows)
    return session.log.dimensions
  }

  detach(sessionId: string, connectionId: string): TerminalDetachAck {
    const session = this.require(sessionId)
    const connection = session.connections.get(connectionId)
    session.connections.delete(connectionId)
    connection?.abort.abort()
    return { status: 'detached', terminalSessionId: sessionId, connectionId }
  }

  async prompt(sessionId: string, command: AgentInteractiveSessionPromptCommand): Promise<AgentInteractiveSessionPromptAcknowledgement> {
    const session = this.require(sessionId)
    this.requireRef(session, command.ref)
    const base = { operationId: command.operationId, requestDigest: command.requestDigest, ref: command.ref, control: command.control }
    const replayed = this.replay<AgentInteractiveSessionPromptAcknowledgement>(session, command.operationId, command.requestDigest)
    if (replayed === 'conflict') {
      return AgentInteractiveSessionPromptAcknowledgementSchema.parse({ ...base, status: 'conflict',
        existingRequestDigest: session.operations.get(command.operationId)!.requestDigest })
    }
    if (replayed) return { ...replayed, status: 'replayed' }
    this.requireControl(session, command.control)
    if (session.exit) throw new InteractiveError('the runner has exited', 409, 'not_running')
    // The operation is recorded before any byte is typed, so a retry during delivery cannot type it twice.
    const acknowledgement = AgentInteractiveSessionPromptAcknowledgementSchema.parse({ ...base, status: 'accepted' })
    this.remember(session, command.operationId, command.requestDigest, acknowledgement)
    // A paste, then Enter: the runner takes the text as one prompt however many lines it has. A runner
    // reads a paste before it reads the key after it, so Enter follows a moment later.
    const safe = command.prompt.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '')
    const delivered = session.typing.then(async () => {
      session.pty.write(`\x1b[200~${safe}\x1b[201~`)
      await new Promise((resolve) => setTimeout(resolve, PROMPT_ENTER_MS))
      session.pty.write('\r')
    })
    session.typing = delivered
    await delivered
    session.lastActivityAt = new Date()
    return acknowledgement
  }

  async stop(sessionId: string, command: AgentInteractiveSessionStopCommand): Promise<AgentInteractiveSessionStopAcknowledgement> {
    const session = this.require(sessionId)
    this.requireRef(session, command.ref)
    const base = { operationId: command.operationId, requestDigest: command.requestDigest, ref: command.ref, control: command.control }
    const replayed = this.replay<AgentInteractiveSessionStopAcknowledgement>(session, command.operationId, command.requestDigest)
    if (replayed === 'conflict') {
      return AgentInteractiveSessionStopAcknowledgementSchema.parse({ ...base, status: 'conflict', effect: 'unknown',
        existingRequestDigest: session.operations.get(command.operationId)!.requestDigest })
    }
    if (replayed) return { ...replayed, status: 'replayed', effect: session.exit ? (replayed.effect === 'not_live' ? 'not_live' : 'stopped') : replayed.effect }
    this.requireControl(session, command.control)
    // The runner is told once and has its grace either way; the request only waits a short while for it.
    if (!session.exit) this.terminate(session)
    const stopped = session.exit ? null : await this.left(session, STOP_REPLY_MS)
    const acknowledgement = AgentInteractiveSessionStopAcknowledgementSchema.parse({ ...base, status: 'accepted',
      effect: stopped === null ? 'not_live' : stopped ? 'stopped' : 'stop_requested' })
    this.remember(session, command.operationId, command.requestDigest, acknowledgement)
    return acknowledgement
  }

  /** Canonical events for one session, replayed from `since` and then live. The cursor is checked before any event. */
  observerEvents(sessionId: string, since: number | undefined, signal: AbortSignal): AsyncGenerator<RuntimeEventEnvelope> {
    const session = this.require(sessionId)
    try {
      session.observer.assertCursor(since)
    } catch (error) {
      if (error instanceof ObserverCursorEvicted) throw new InteractiveError(`${error.message}; reconnect without a cursor`, 410, 'cursor_evicted')
      throw error
    }
    return session.observer.read(since, signal)
  }

  /** The Bridge is closing: every runner is told to leave. One still leaving when the Bridge is gone gets SIGHUP from
   *  the terminal helper, as from a closed terminal, and keeps the helper's grace before any kill. */
  async shutdown(): Promise<void> {
    const live = [...this.sessions.values()].filter((session) => !session.exit)
    for (const session of live) this.terminate(session)
    await Promise.all(live.map((session) => this.left(session, SHUTDOWN_WAIT_MS)))
  }

  /** SIGTERM to the runner's group, SIGKILL only if it is still there after the grace. One sequence per session,
   *  however many callers ask: a second SIGTERM can make a runner drop the work it was finishing. */
  private terminate(session: Session): void {
    session.stopRequested = true
    session.stopping ??= (async () => {
      session.pty.signal('TERM')
      if (await this.left(session, STOP_GRACE_MS)) return
      session.pty.signal('KILL')
    })()
  }

  /** True if the runner is gone within `ms`. */
  private async left(session: Session, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    // The timer never keeps a closing Bridge alive.
    const timeout = new Promise<false>((done) => { timer = setTimeout(() => done(false), ms); timer.unref() })
    try { return await Promise.race([session.pty.exited.then(() => true as const), timeout]) } finally { clearTimeout(timer) }
  }

  private applySize(session: Session, cols: number, rows: number): void {
    session.pty.resize(cols, rows)
    session.log.resize(cols, rows)
    session.lastActivityAt = new Date()
  }

  /** Make the runner draw its screen again: a terminal only redraws when its size really changes. */
  private redraw(session: Session): void {
    const { cols, rows } = session.log.dimensions
    if (rows < 2) return
    session.pty.resize(cols, rows - 1)
    setTimeout(() => { if (!session.exit) session.pty.resize(session.log.dimensions.cols, session.log.dimensions.rows) }, REDRAW_MS)
  }

  private writable(sessionId: string, connectionId: string, control: AgentInteractiveSessionControlClaim): Session {
    const session = this.require(sessionId)
    if (!session.connections.has(connectionId)) throw new InteractiveError('this connection is not attached; attach again', 404, 'unknown_connection')
    this.requireControl(session, control)
    if (session.exit) throw new InteractiveError('the runner has exited', 409, 'not_running')
    return session
  }

  private require(sessionId: string): Session {
    const session = this.sessions.get(sessionId)
    if (!session) throw new InteractiveError(`no interactive session ${JSON.stringify(sessionId)} on this Bridge`, 404, 'unknown_session')
    return session
  }

  private requireRef(session: Session, ref: AgentInteractiveSessionRef): void {
    if (canonicalCandidateDigest(ref) !== session.refDigest) {
      throw new InteractiveError('the reference names a different process than this session runs', 409, 'ref_mismatch')
    }
  }

  private requireControl(session: Session, control: AgentInteractiveSessionControlClaim): void {
    const current = session.control
    if (control.refDigest !== current.refDigest || control.generation !== current.generation || control.leaseId !== current.leaseId) {
      throw new InteractiveError(`stale control claim; the current generation is ${current.generation}`, 409, 'stale_control')
    }
    if (Date.parse(current.expiresAt) <= Date.now()) {
      throw new InteractiveError(`the control claim expired at ${current.expiresAt}; claim generation ${current.generation + 1}`, 409, 'control_expired')
    }
  }

  private replay<T>(session: Session, operationId: string, requestDigest: string): T | 'conflict' | undefined {
    const stored = session.operations.get(operationId)
    if (!stored) return undefined
    return stored.requestDigest === requestDigest ? stored.acknowledgement as T : 'conflict'
  }

  private remember(session: Session, operationId: string, requestDigest: string, acknowledgement: unknown): void {
    session.operations.set(operationId, { requestDigest, acknowledgement })
    if (session.operations.size > MAX_OPERATIONS) session.operations.delete(session.operations.keys().next().value!)
  }

  private startData(session: Session): InteractiveStartData {
    const status = this.statusOf(session)
    if (status.state === 'exited') return { ...status, control: session.control }
    return { state: 'running', ref: session.ref, control: session.control, streamUrl: `/v1/interactive/${encodeURIComponent(session.sessionId)}/terminal` }
  }

  private statusOf(session: Session): AgentInteractiveSessionStatus {
    const exit = session.exit
    return AgentInteractiveSessionStatusSchema.parse(exit
      ? { state: 'exited', ref: session.ref, endedAt: exit.endedAt.toISOString(), reason: exit.reason,
          ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }), ...(exit.exitSignal === undefined ? {} : { exitSignal: exit.exitSignal }) }
      : { state: 'running', ref: session.ref })
  }

  private terminalRef(session: Session, connectionId: string): TerminalSessionRef {
    const size = session.log.dimensions
    const exit = session.exit
    return TerminalSessionRefSchema.parse({
      terminalSessionId: session.sessionId,
      parentExecutionId: session.ref.run.executionId,
      name: session.launch.runner,
      shell: basename(session.launch.command),
      cwd: session.cwd,
      cols: size.cols,
      rows: size.rows,
      connectionId,
      createdAt: session.createdAt.toISOString(),
      lastActivityAt: session.lastActivityAt.toISOString(),
      expiresAt: new Date(Date.now() + TERMINAL_REF_TTL_MS).toISOString(),
      isRunning: !exit,
      ...(exit?.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
      ...(exit?.exitSignal === undefined ? {} : { exitSignal: exit.exitSignal }),
      attachCount: session.connections.size,
    })
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
