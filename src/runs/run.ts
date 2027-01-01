/**
 * One durable server-owned backend job.
 *
 * The run owns its identity, its abort controller, its terminal outcome, and
 * the policy for every state transition. Five collaborators own the
 * mechanisms: a bounded replay log, the two protocol faces that write into it
 * (OpenAI deltas and canonical runtime events), a serialized native-control
 * lane for the retained provider child, and a ledger of outstanding dialogs.
 */

import type { ChatDelta, NativeSession, ProfileMaterializationReceipt } from '../backends/types.js'
import type { RuntimeEventEnvelope } from '@tangle-network/agent-interface'
import { RunStops } from '../executors/run-stops.js'
import { CanonicalRunStream } from './canonical-stream.js'
import { DeltaRunStream } from './delta-stream.js'
import { RunInteractionCancelledError, RunLifetimeExceededError } from './errors.js'
import { describeRunFailure } from './error-shape.js'
import { RunInteractionLedger } from './interactions.js'
import { NativeRunControl } from './native-control.js'
import { RunReplayLog } from './replay-log.js'
import type {
  CanonicalEventInput,
  CanonicalEventListener,
  PendingRunInteraction,
  RunClaimOptions,
  RunOwner,
  RunRetention,
  RunSnapshot,
  NativeRunCapture,
  RunState,
  RunStatus,
  SeqDelta,
} from './types.js'

export class Run {
  readonly startedAt = Date.now()
  private status: RunStatus = 'running'
  private endedAt: number | null = null
  private cancelRequestedAt: number | null = null
  private disposed = false
  private disposalPromise: Promise<void> | null = null
  private nativeCancellationRequest: Promise<boolean> | null = null
  private readonly log: RunReplayLog
  private readonly canonical: CanonicalRunStream
  private readonly deltas: DeltaRunStream
  private readonly native: NativeRunControl
  private readonly interactions = new RunInteractionLedger()
  /** The processes the executors started for this run's source. */
  private readonly stops = new RunStops()
  private lifetimeTimer: ReturnType<typeof setTimeout> | null = null

  /** Aborts the owned backend job. A socket signal never reaches this controller. */
  private readonly ac = new AbortController()
  /** The one pump promise; its presence prevents duplicate backend consumption. */
  private settled?: Promise<void>
  private finishing?: Promise<void>
  private nativeCapture?: NativeRunCapture
  /** The turn never reached the runner, so what the runner last ended was an earlier turn. */
  private canonicalSetupFailed = false
  /** Typed failure raised before the backend produced any output. */
  private setupError: unknown
  /**
   * The failure that ended this run, whenever it happened. Separate from
   * `setupError` because only a PRE-OUTPUT failure can replace the whole
   * response with an HTTP error; a failure after output still has to reach the
   * caller, and recording it only when `seq === 0` is what turned a mid-stream
   * auth failure into a 200 with an empty completion and no reason.
   */
  private failureError: unknown

  constructor(
    readonly id: string,
    readonly requestDigest: string,
    onForget: (id: string, run: Run) => void,
    private readonly retention: RunRetention,
    readonly owner: RunOwner = 'one-shot',
    readonly sessionId?: string,
    readonly executionId?: string,
    readonly provider?: string,
    readonly environmentId?: string,
    private readonly commitDelta?: RunClaimOptions['commitDelta'],
    private readonly commitSnapshot?: RunClaimOptions['commitSnapshot'],
    private readonly commitCanonicalEvent?: RunClaimOptions['commitCanonicalEvent'],
    private readonly onNativeControlLost?: RunClaimOptions['onNativeControlLost'],
    readonly model?: string,
    startAfterSeq = 0,
  ) {
    this.log = new RunReplayLog({
      runId: id,
      startAfterSeq,
      retention,
      isClosed: () => this.isTerminal() || this.disposed,
      onIdentityExpired: () => onForget(id, this),
      ...(commitSnapshot ? { onDeltaCommitted: (checkpoint) => this.commitSnapshot!({ ...this.snapshot(), ...checkpoint }) } : {}),
      ...(commitDelta ? { commitDelta } : {}),
      ...(commitCanonicalEvent ? { commitCanonicalEvent } : {}),
      onCommitFailure: (error) => this.canonical.markDurabilityUnknown(error),
    })
    this.canonical = new CanonicalRunStream(this.log, {
      signal: this.ac.signal,
      commitsDurably: Boolean(commitCanonicalEvent),
      cancelOutstandingInteractions: (reason) => this.cancelOutstandingInteractions(reason),
      recordFailure: (error) => {
        this.failureError ??= error
      },
      setFailure: (error) => {
        this.failureError = error
      },
      finish: (status) => this.finish(status),
    })
    this.deltas = new DeltaRunStream(this.log, {
      runId: id,
      signal: this.ac.signal,
      recordFailure: (error) => {
        this.failureError ??= error
      },
      setFailure: (error) => {
        this.failureError = error
      },
      setSetupError: (error) => {
        this.setupError = error
      },
      markDurabilityUnknown: (error) => {
        this.canonical.markDurabilityUnknown(error)
      },
      finish: (status) => this.finish(status),
    })
    this.native = new NativeRunControl({
      runId: id,
      isDisposed: () => this.disposed,
      shouldReportLoss: () => !this.disposed && !this.isCancelling(),
      reportLoss: (reason) =>
        this.onNativeControlLost?.({
          runId: this.id,
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          reason,
        }),
    })
    if (retention.maxLifetimeMs > 0) {
      this.lifetimeTimer = setTimeout(() => { void this.expireLifetime() }, retention.maxLifetimeMs)
      this.lifetimeTimer.unref?.()
    }
  }

  /** The backend consumes this signal; only `cancel()` aborts it. */
  get signal(): AbortSignal {
    return this.ac.signal
  }

  snapshot(): RunSnapshot {
    return {
      id: this.id,
      requestDigest: this.requestDigest,
      status: this.status,
      state: this.state(),
      terminal: this.isTerminal(),
      attachedReaders: this.log.readers(),
      cancelRequestedAt: this.cancelRequestedAt,
      lastSeq: this.log.lastSeq(),
      replay: this.log.replayWindow(),
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      identityExpiresAt: this.log.identityExpiry(),
      ...(this.provider ? { provider: this.provider } : {}),
      ...(this.environmentId ? { environmentId: this.environmentId } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.executionId ? { executionId: this.executionId } : {}),
      canonicalLastSeq: this.log.canonicalLastSeq(),
      lifetimeExpiresAt: this.isTerminal() || this.retention.maxLifetimeMs === 0
        ? null
        : this.startedAt + this.retention.maxLifetimeMs,
      profileMaterialization: this.log.profileReceipt() as ProfileMaterializationReceipt | null,
      ...(this.nativeCapture ? { nativeCapture: this.nativeCapture } : {}),
      ...(this.log.continuations().length ? { continuations: this.log.continuations() } : {}),
    }
  }

  /**
   * Commit the turn's snapshot or the stopped process's copy before the terminal transaction.
   */
  setNativeCapture(capture: NativeRunCapture): void {
    if (this.isTerminal()) throw new Error('Native producer commitment is already closed')
    this.nativeCapture = Object.freeze({ ...capture })
  }

  setNativeControl(control: NativeSession): void {
    this.native.set(control)
  }

  nativeSession(): NativeSession | null {
    return this.native.live()
  }

  /** Let go of a runner that ended by itself, so this run can take the one that replaces it. */
  async releaseLostNativeControl(control: NativeSession): Promise<void> {
    if (!control.isClosed()) throw new Error(`run ${this.id} still has a live native session`)
    this.cancelOutstandingInteractions('the agent stopped')
    if (await this.lostRunnerLeftSomething()) throw new Error(`something the runner of run ${this.id} started may still run`)
  }

  /**
   * Waits until a runner this run lost, and what it started, have ended, and rejects while something still runs. False
   * when nothing is left, or this run lost no runner. True when that cannot be told any more: the runner was killed
   * together with the parent that kept what it started.
   */
  lostRunnerLeftSomething(): Promise<boolean> {
    return this.native.releaseLost()
  }

  /** Keep disposal pending while an asynchronous start or handoff may return a child. */
  reserveNativeControlAttachment(): () => void {
    return this.native.reserveAttachment()
  }

  /**
   * Transfer a retained provider session to the next native run without
   * letting the ended run close it when its replay window expires.
   */
  takeNativeControl(control: NativeSession): Promise<boolean> {
    return this.native.lane(async () => {
      if (!this.leavesNativeOpen(this.status)) return false
      return this.native.releaseForHandoff(control)
    })
  }

  /** The runner outlives a turn it ended itself: a completed one, or one it failed, as at a usage limit. */
  private leavesNativeOpen(status: RunStatus): boolean {
    if (this.isCancelling() || this.canonicalSetupFailed) return false
    return status === 'done' || (status === 'error' && this.native.current()?.lastTurnEnded?.() === true)
  }

  /** Inspect retained provider state while close and handoff are excluded. */
  inspectNativeControl(control: NativeSession, operation: (native: NativeSession) => Promise<void>): Promise<boolean> {
    return this.native.inspect(control, operation)
  }

  /**
   * End the runner an ended turn left open; its session goes on in a new process. False when this run no longer holds it.
   * Rejects while something of it may still run, and the run keeps hold of it (`lostRunnerLeftSomething`).
   */
  async endIdleNativeControl(control: NativeSession): Promise<boolean> {
    if (!this.isTerminal() || !this.native.owns(control)) return false
    await this.native.finalize(false)
    return true
  }

  /** Close one retained native session without surrendering retry ownership. */
  closeNativeControl(control: NativeSession): Promise<boolean> {
    return this.native.close(control)
  }

  registerInteraction(interaction: PendingRunInteraction): void {
    this.interactions.register(interaction)
  }

  interaction(id: string): PendingRunInteraction | null {
    return this.interactions.get(id)
  }

  /** Claim one interaction so distinct operation ids cannot answer it twice. */
  claimInteraction(id: string): PendingRunInteraction | null {
    if (this.isTerminal() || this.finishing) return null
    return this.interactions.claim(id)
  }

  releaseInteractionClaim(id: string): void {
    this.interactions.releaseClaim(id)
  }

  interactionIsResolving(id: string): boolean {
    return this.interactions.isResolving(id)
  }

  resolveInteraction(id: string, responseDigest?: string): void {
    this.interactions.resolve(id, responseDigest)
  }

  interactionWasResolved(id: string): boolean {
    return this.interactions.wasResolved(id)
  }

  resolvedInteractionDigest(id: string): string | null {
    return this.interactions.resolvedDigest(id)
  }

  interactionWasCancelled(id: string): boolean {
    return this.interactions.wasCancelled(id)
  }

  markInteractionEffectUnknown(id: string): void {
    this.interactions.markEffectUnknown(id)
  }

  interactionWasEffectUnknown(id: string): boolean {
    return this.interactions.wasEffectUnknown(id)
  }

  appendCanonical(input: CanonicalEventInput): RuntimeEventEnvelope {
    return this.canonical.append(input)
  }

  subscribeCanonical(listener: CanonicalEventListener): () => void {
    return this.canonical.subscribe(listener)
  }

  /** Consume one canonical event source to a terminal status, exactly once. */
  pumpCanonical(source: AsyncIterable<CanonicalEventInput>): Promise<void> {
    if (this.settled) return this.settled
    this.settled = this.canonical.pump(source)
    return this.settled
  }

  failCanonicalSetup(error: unknown): void {
    if (this.settled || this.isTerminal()) return
    this.canonicalSetupFailed = true
    this.settled = this.canonical.failSetup(error)
  }

  /** Consume one delta source to a terminal status, exactly once. */
  pump(
    source: AsyncIterable<ChatDelta>,
    options: { terminalReceipt?: () => ProfileMaterializationReceipt | undefined; requireFinalOutput?: boolean } = {},
  ): Promise<void> {
    if (this.settled) return this.settled
    this.settled = this.deltas.pump(this.stops.own(source), options)
    return this.settled
  }

  /** Commit a claimed run whose admission/backend setup failed before `pump()`. */
  failSetup(error: unknown): void {
    if (this.settled || this.isTerminal()) return
    this.settled = this.deltas.failSetup(error)
  }

  isCancelling(): boolean {
    return this.cancelRequestedAt !== null || this.ac.signal.aborted || this.disposed
  }

  /** Serialize native writes and cancellation so a response cannot race abort. */
  withNativeControl<T>(operation: (native: NativeSession) => Promise<T>): Promise<T> {
    return this.native.lane(async () => {
      const native = this.native.current()
      if (!native || this.isCancelling()) throw new RunInteractionCancelledError(this.id)
      return operation(native)
    })
  }

  state(): RunState {
    if (this.isTerminal()) return 'terminal'
    if (this.cancelRequestedAt !== null) return 'cancelling'
    return this.log.readers() > 0 ? 'running' : 'detached'
  }

  isTerminal(): boolean {
    return this.status !== 'running'
  }

  /** Failure raised before any output — the only kind that can replace the body. */
  dispatchError(): unknown {
    return this.setupError
  }

  /** The failure that ended this run, before or after output. */
  failure(): unknown {
    return this.failureError
  }

  /** Resolve once output begins or dispatch reaches a terminal failure. */
  whenStarted(): Promise<void> {
    return this.log.whenStarted()
  }

  /** Resolve only after the owned backend job reaches a terminal state. */
  async whenTerminal(): Promise<RunSnapshot> {
    while (!this.isTerminal() && !this.disposed) {
      await this.log.waitForChange()
    }
    await (this.disposalPromise ?? this.native.finalization())
    return this.snapshot()
  }

  /** Fail closed unless every event after this cursor remains available. */
  assertReplayCursor(afterSeq: number): void {
    this.log.assertReplayCursor(afterSeq)
  }

  /**
   * Attach one transport reader. The optional signal detaches only this
   * reader; it never propagates to the backend's owned abort controller.
   */
  async *attach(afterSeq = 0, readerSignal?: AbortSignal): AsyncGenerator<SeqDelta> {
    yield* this.log.attach(afterSeq, readerSignal)
  }

  /** Signal cancellation once. Terminal proof comes later from `pump()`. */
  cancel(): boolean {
    if (this.isTerminal() || this.finishing || this.cancelRequestedAt !== null) return false
    if (this.native.current()) {
      if (this.nativeCancellationRequest) return false
      void this.requestNativeCancellation().catch((error) => {
        console.error(`[cli-bridge] run ${this.id} termination proof failed:`, error)
      })
      return true
    }
    this.cancelRequestedAt = Date.now()
    try {
      this.cancelOutstandingInteractions('run cancelled')
    } catch (error) {
      this.canonical.markDurabilityUnknown(error)
    }
    this.ac.abort()
    this.log.wakeAll()
    return true
  }

  /**
   * Queue cancellation behind any native response already in flight.
   * The run is not marked cancelling until that response has either completed
   * and recorded its outcome or failed, so the two durable acknowledgements
   * cannot disagree about which native side effect won the race.
   */
  requestNativeCancellation(): Promise<boolean> {
    if (this.nativeCancellationRequest) return this.nativeCancellationRequest
    const native = this.native.current()
    if (!native) return Promise.resolve(this.cancel())

    const request = this.native.lane(async (): Promise<boolean> => {
      if (this.isTerminal() || this.finishing || this.cancelRequestedAt !== null || !this.native.owns(native)) {
        return false
      }
      const finalization = Promise.resolve().then(() => this.native.finalizeControl(native, true))
      this.native.track(finalization)
      this.cancelRequestedAt = Date.now()
      let cancellationFailure: unknown
      try {
        this.cancelOutstandingInteractions('run cancelled')
      } catch (error) {
        cancellationFailure = error
        this.canonical.markDurabilityUnknown(error)
      }
      this.ac.abort()
      this.log.wakeAll()
      let finalizationFailure: unknown
      try {
        await finalization
      } catch (error) {
        finalizationFailure = error
      }
      if (cancellationFailure || finalizationFailure) {
        throw cancellationFailure ?? finalizationFailure
      }
      return true
    })
    this.nativeCancellationRequest = request
    return request
  }

  /** Cancel and forget immediately during bridge shutdown/tests. */
  dispose(): Promise<void> {
    if (this.disposalPromise) return this.disposalPromise
    if (!this.disposed) {
      if (!this.isTerminal()) {
        if (this.cancelRequestedAt === null) this.cancelRequestedAt = Date.now()
        this.ac.abort()
        this.status = this.canonical.durabilityUnknown() || !this.stops.proven ? 'unknown' : 'cancelled'
        this.endedAt = Date.now()
      }
      this.disposed = true
      if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer)
      this.lifetimeTimer = null
      this.log.discard()
    }
    const cleanup = this.native.dispose(() => this.cancelRequestedAt !== null || !this.isTerminal())
    this.disposalPromise = cleanup
    void cleanup.catch(() => {
      if (this.disposalPromise === cleanup && this.native.current()) this.disposalPromise = null
    })
    return cleanup
  }

  private finish(status: Exclude<RunStatus, 'running'>): Promise<void> {
    if (this.finishing) return this.finishing
    this.finishing = this.commitTerminal(status)
    return this.finishing
  }

  private async commitTerminal(status: Exclude<RunStatus, 'running'>): Promise<void> {
    this.log.seal()
    await this.log.flush()
    // Every ending says that nothing of the run is left, and a caller may start its next work on that word. When the
    // runner could not be proven gone, the run's end is unknown. A retained runner outlives its turn, so only
    // `cancelled` speaks for it.
    const released = status !== 'cancelled' || !this.nativeCancellationRequest
      || await this.nativeCancellationRequest.then(() => true, () => false)
    const stopped = await this.stops.settle() !== 'unconfirmed'
    if (!stopped) console.error(`[cli-bridge] run ${this.id} ended as ${status}, but a process it started could not be proven gone`)
    const gone = released && stopped
    if (this.isTerminal() || this.disposed) return
    try {
      this.cancelOutstandingInteractions(status === 'cancelled' ? 'run cancelled' : 'run ended')
    } catch (error) {
      this.canonical.markDurabilityUnknown(error)
    }
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer)
    this.lifetimeTimer = null
    const endedAt = Date.now()
    let outcome: Exclude<RunStatus, 'running'> = this.canonical.durabilityUnknown() || !gone
      ? 'unknown'
      : this.failureError instanceof RunLifetimeExceededError ? 'error' : status
    const terminalSnapshot = (): RunSnapshot => ({
      ...this.snapshot(),
      status: outcome,
      state: 'terminal',
      terminal: true,
      endedAt,
      lifetimeExpiresAt: null,
      replay: { ...this.log.replayWindow(), expiresAt: endedAt + this.retention.replayRetentionMs },
      identityExpiresAt: endedAt + this.retention.identityRetentionMs,
    })
    try {
      await this.commitSnapshot?.(terminalSnapshot())
    } catch (error) {
      this.failureError ??= error
      this.canonical.markDurabilityUnknown(error)
      outcome = 'unknown'
      try { await this.commitSnapshot?.(terminalSnapshot()) } catch {
        // The durable admission remains at its last acknowledged checkpoint.
      }
    }
    if (this.disposed) return
    this.status = outcome
    this.endedAt = endedAt
    if (outcome !== 'done' && !this.leavesNativeOpen(outcome) && !this.nativeCancellationRequest) void this.native.finalize(false).catch((error) => {
      console.error(`[cli-bridge] run ${this.id} finalization proof failed:`, error)
    })
    this.log.scheduleRetention(endedAt)
    this.log.wakeAll()
  }

  private async expireLifetime(): Promise<void> {
    this.lifetimeTimer = null
    if (this.isTerminal() || this.disposed) return
    const error = new RunLifetimeExceededError(this.id, this.retention.maxLifetimeMs)
    this.failureError = error
    if (this.log.lastSeq() === 0) this.setupError = error
    this.ac.abort()
    try {
      this.cancelOutstandingInteractions('run lifetime exceeded')
    } catch (failure) {
      this.canonical.markDurabilityUnknown(failure)
    }
    try {
      await this.log.append({ finish_reason: 'error', error: describeRunFailure(error) })
    } catch (failure) {
      this.canonical.markDurabilityUnknown(failure)
    }
    await this.finish('error')
    console.error(`[cli-bridge] ${error.message}`)
  }

  private cancelOutstandingInteractions(reason: string): void {
    this.interactions.cancelAll(
      reason,
      this.commitCanonicalEvent
        ? (id, why) => {
            this.canonical.append({ event: { type: 'interaction.cancel', id, reason: why } })
          }
        : null,
    )
  }
}
