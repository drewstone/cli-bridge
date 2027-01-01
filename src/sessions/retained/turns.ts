/**
 * Admission and execution of one retained turn.
 *
 * The order here is the contract. The durable run admission is claimed before
 * any provider process starts, the exact run owner is published before the
 * first asynchronous step, and a continuation only proceeds after the native
 * child re-proves its context boundary. A turn that cannot complete every one
 * of those steps leaves the session in a state a caller can act on rather than
 * a plausible-looking one.
 */

import {
  canonicalCandidateDigest,
  normalizeInputParts,
  type NativeContextBoundaryProof,
  type InteractionRequest,
  type AgentProfile,
  type RequestedInteractions,
} from '@tangle-network/agent-interface'
import type { BackendRegistry } from '../../backends/registry.js'
import type { Backend, ChatRequest, NativeSession } from '../../backends/types.js'
import { RunAdmissionClosedError, RunIdentityConflictError, type Run, type RunRegistry } from '../../runs/registry.js'
import { resolveHostAcquireDeadlineMs } from '../../executors/host.js'
import type { RetainedSessionRecord, SessionStore } from '../store.js'
import { admittedTurnInteractions, isNativeBackend } from './capabilities.js'
import { nativeTurnOptions } from './turn-options.js'
import { noteTurnLogin } from '../../backends/health.js'
import {
  retainedBoundaryBinding,
  staleBoundaryExpectation,
  verifyRetainedBoundary,
  type RetainedBoundaryBinding,
} from './context-boundary.js'
import { canonicalTurn } from './native-turn.js'
import { KILLED_FROM_OUTSIDE, RESTARTED_RUNNER_PROMPT, turnAcrossRestarts } from './runner-restart.js'
import { RUNNER_CONTROLS_KEY, recordedRunnerControls, retainedRunSnapshot, unknownRunSnapshot, type RetainedSessionState } from './state.js'
import { renderTurnInput, type RetainedTurnInput } from './schema.js'
import {
  parseSafeCallerMetadata,
  parseSafeRetainedMcp,
  parseSafeRetainedRuntimeAttachments,
  parseSafePublicRecord,
  parseSafeRetainedEnv,
  retainedExecutionSchema,
  retainedPublicRecordSchema,
  snapshotRetainedAgentProfile,
  takeRuntimeCoordinationBearer,
  type RetainedExecution,
} from './contract.js'
import { commitCompletedTurn, recoverFailedTurnAdmission } from './turn-commit.js'
import type { TurnLaneOptions, TurnLanes } from './turn-lane.js'
import { ENVIRONMENT_ID, RetainedSessionError, type RetainedSessionServiceOptions, type RetainedTurnResult } from './types.js'
import type { RetainedContextTransfers } from './context-transfer.js'

export interface RetainedTurnRunnerOptions extends Pick<RetainedSessionServiceOptions, 'admitSubscription' | 'prepareNativeCoordination' | 'interactionPolicy' | 'rawCaptureDir' | 'observeJournal' | 'resolveNativeJail'> {
  store: SessionStore
  registry: BackendRegistry
  runs: RunRegistry
  state: RetainedSessionState
  lanes: TurnLanes
  isClosing: (id: string) => boolean
  /** Answer a provider dialog for the Bridge: denied when unrequested, or as the turn's policy says. */
  answerInteraction: (input: {
    run: import('../../runs/registry.js').Run
    request: InteractionRequest
    nativeId: string
  }, decision: 'allow' | 'deny') => Promise<void>
  contextTransfers: RetainedContextTransfers
  changes?: import('../../change-ledger/recorder.js').ChangeRecorder
}

export interface RetainedBeginTurnOptions extends TurnLaneOptions {
  /** Digest of the authenticated bridge caller that owns context admission. */
  callerId?: string
  /** Native continuation callers must compare this inside the turn owner. */
  expectedContextBoundary?: NativeContextBoundaryProof
  /** Report the source proof observed during the same native handoff check. */
  onBoundaryVerified?: (proof: NativeContextBoundaryProof) => void
  /**
   * Session lineage from the turn's `x-tangle-*` headers. Only a turn that starts the native
   * process uses it: the harness child keeps the lineage it started with for its whole life.
   */
  childLineage?: Readonly<Record<string, string>> | null
}

export class RetainedTurnRunner {
  private readonly store: SessionStore
  private readonly registry: BackendRegistry
  private readonly runs: RunRegistry
  private readonly state: RetainedSessionState
  private readonly lanes: TurnLanes
  private readonly isClosing: (id: string) => boolean
  private readonly answerInteraction: RetainedTurnRunnerOptions['answerInteraction']
  private readonly contextTransfers: RetainedContextTransfers
  private readonly changes: RetainedTurnRunnerOptions['changes']
  private readonly admitSubscription: RetainedTurnRunnerOptions['admitSubscription']
  private readonly prepareNativeCoordination: RetainedTurnRunnerOptions['prepareNativeCoordination']
  private readonly rawCaptureDir: RetainedTurnRunnerOptions['rawCaptureDir']
  private readonly observeJournal: RetainedTurnRunnerOptions['observeJournal']
  private readonly resolveNativeJail: RetainedTurnRunnerOptions['resolveNativeJail']
  private readonly operatorInteractionPolicy: RetainedTurnRunnerOptions['interactionPolicy']
  private readonly nativeCoordination = new WeakMap<NativeSession, string>()
  /** In-flight durable commits, keyed by run id. */
  private readonly finalizations = new Map<string, Promise<void>>()
  /** What the turns that started a live runner gave it beyond the session's record. */
  private readonly launches = new WeakMap<NativeSession, RunnerLaunch>()
  /** The same for a runner that was ended to free its slot, for the process that continues its session. Memory only. */
  private readonly endedLaunches = new Map<string, RunnerLaunch>()
  /** Runners being ended to free their slots, by session. */
  private readonly endings = new Map<string, Promise<boolean>>()

  constructor(options: RetainedTurnRunnerOptions) {
    this.store = options.store
    this.registry = options.registry
    this.runs = options.runs
    this.state = options.state
    this.lanes = options.lanes
    this.isClosing = options.isClosing
    this.answerInteraction = options.answerInteraction
    this.contextTransfers = options.contextTransfers
    this.changes = options.changes
    this.admitSubscription = options.admitSubscription
    this.prepareNativeCoordination = options.prepareNativeCoordination
    this.rawCaptureDir = options.rawCaptureDir
    this.observeJournal = options.observeJournal
    this.resolveNativeJail = options.resolveNativeJail
    this.operatorInteractionPolicy = options.interactionPolicy
  }

  async beginTurn(id: string, input: RetainedTurnInput, options: RetainedBeginTurnOptions = {}): Promise<RetainedTurnResult> {
    if (!input.run_id) {
      throw new RetainedSessionError('retained turns require a stable run_id', 400, 'invalid_request_error')
    }
    const retained = this.state.require(id)
    const control = this.runs.nativeSession(id)
    // A turn whose run has ended holds the lane only while its finalization commits (for some
    // agents a round trip to the child); the next turn waits for the lane instead of being refused.
    const finalizing = retained.runId !== null && this.runs.get(retained.runId)?.snapshot().terminal === true
    const executionActive =
      (control && !control.run.snapshot().terminal) ||
      (this.lanes.isActive(id) && retained.status === 'running' && !finalizing)
    if (!options.queue && executionActive) {
      // A retry for an admitted run is read-only. Resolve it before the lane
      // check so the same operation remains idempotent during finalization.
      if (this.runs.get(input.run_id) || this.store.getRetainedRun(input.run_id)) {
        return this.beginTurnNow(id, input, options)
      }
      throw new RetainedSessionError(
        'a turn is already active; use the steering endpoint for active-run input',
        409,
        'active_run',
      )
    }
    const ticket = await this.lanes.acquire(id, options)
    let admitted = false
    try {
      // These check-and-claim operations intentionally contain no await. A
      // close therefore cannot observe the session between turn ownership and
      // native-child attachment, including during a continuation handoff.
      if (this.isClosing(id)) {
        throw new RetainedSessionError('retained session is closing', 409, 'invalid_state')
      }
      this.state.beginAdmission(id)
      admitted = true
      const result = await this.beginTurnNow(id, input, options)
      const run = this.runs.get(result.run.id)
      if (!run) {
        ticket.release()
      } else {
        void ticket.releaseAfter(
          (run.snapshot().terminal ? Promise.resolve() : run.whenTerminal()).then(
            () => this.finalizations.get(run.id) ?? Promise.resolve(),
          ),
        ).then(() => this.offerIdleRunner(id))
      }
      return result
    } catch (error) {
      ticket.release()
      throw error
    } finally {
      if (admitted) this.state.endAdmission(id)
    }
  }

  /**
   * Between turns the runner only holds its slot. When somebody waits for one, the executor ends the longest idle runner
   * whose session its harness continues in a new process, which the session's next turn starts.
   */
  private offerIdleRunner(id: string): void {
    const native = this.runs.nativeSession(id)?.session
    native?.executorSlot?.offer({
      canEnd: () => {
        // A turn or a session control in the lane, a close, or work the runner left running keeps it. So does the capture
        // of its turns' evidence, which a process that continues the session has not got.
        if (this.lanes.isActive(id) || this.isClosing(id) || native.captureTurn) return false
        if (native.hasHistory?.() !== true || native.working?.() !== false) return false
        const record = this.store.getRetained(id)
        const control = this.runs.nativeSession(id)
        return record !== null && this.state.reopens(record) && control?.session === native && control.run.snapshot().terminal
      },
      end: () => {
        const ending = this.endIdleRunner(id, native).finally(() => { this.endings.delete(id) })
        this.endings.set(id, ending)
        return ending
      },
    })
  }

  /** Holds the session's lane, so a turn that comes meanwhile waits until the old process is gone and starts the new one. */
  private async endIdleRunner(id: string, native: NativeSession): Promise<boolean> {
    const ticket = await this.lanes.acquire(id, {})
    try {
      const control = this.runs.nativeSession(id)
      if (control?.session !== native) return false
      const launch = this.launches.get(native)
      if (launch) this.endedLaunches.set(id, launch)
      const ended = await control.run.endIdleNativeControl(native)
      if (ended) console.info(`[cli-bridge] ended the idle runner of retained session ${JSON.stringify(id)}: its executor slot was needed; its next turn reopens it`)
      return ended
    } finally {
      ticket.release()
    }
  }

  /** Before a session closes: its runner is not being ended any more, and nothing is kept for a next one. */
  async forgetEndedRunner(id: string): Promise<void> {
    await this.endings.get(id)?.catch(() => {})
    this.endedLaunches.delete(id)
  }

  /** Wait for the owned native turn and its durable session finalization. */
  async waitForRun(runId: string): Promise<void> {
    const run = this.runs.get(runId)
    if (!run) throw new RetainedSessionError(`retained run ${JSON.stringify(runId)} is unknown`, 404, 'unknown_session')
    await run.whenTerminal()
    await (this.finalizations.get(runId) ?? Promise.resolve())
  }

  /** Wait until a session whose turn has ended recorded that turn's outcome and context boundary. */
  async whenRecorded(sessionId: string): Promise<void> {
    const runId = this.store.getRetained(sessionId)?.runId
    if (runId && this.runs.get(runId)?.snapshot().terminal) await this.finalizations.get(runId)?.catch(() => {})
  }

  /** Wait for every in-flight durable commit, or report which ones hung. */
  async awaitFinalizations(timeoutMs: number): Promise<void> {
    const pending = [...this.finalizations.values()]
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error(`timed out after ${timeoutMs}ms waiting for ${pending.length} retained finalization(s)`)),
        timeoutMs,
      )
      timer.unref?.()
    })
    try {
      const settled = await Promise.race([Promise.allSettled(pending), timeout])
      const failure = settled.find((item) => item.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async beginTurnNow(
    id: string,
    input: RetainedTurnInput,
    options: RetainedBeginTurnOptions,
  ): Promise<RetainedTurnResult> {
    const retained = this.state.require(id)
    if (retained.status === 'closed' || retained.status === 'cancelled') {
      throw new RetainedSessionError(
        `retained session ${JSON.stringify(id)} is ${retained.status}`,
        409,
        'invalid_state',
      )
    }
    const binding = options.expectedContextBoundary && retainedBoundaryBinding(retained, options.expectedContextBoundary)
    const prompt = renderTurnInput(input)
    const config = this.requestConfig(retained, input)
    if (config.execution?.kind === 'sandbox') {
      throw new RetainedSessionError(
        'retained native sessions cannot execute in a sandbox; use /v1/chat/completions for sandbox execution',
        501,
        'capability_denied',
      )
    }
    const backend = this.registry.byName(retained.backend)
    if (input.tool_choice) {
      if (!backend?.textOnlyTurnRejection || !isNativeBackend(backend)) {
        throw new RetainedSessionError('the selected native backend cannot enforce a text-only turn', 400, 'capability_denied')
      }
      const refusal = backend.textOnlyTurnRejection(config.profile as AgentProfile | undefined)
      if (refusal) throw new RetainedSessionError(refusal, 400, 'capability_denied')
    }
    const runId = input.run_id!
    const executionId = input.execution_id ?? input.turn_id ?? runId
    const interactions = admittedTurnInteractions(retained.capabilities, input.interactions)
    // The operator's policy is the Bridge's own decision and wins over the turn's and the session's. It stays out of
    // the turn's request digest below, which covers what the caller sent.
    const interactionPolicy = this.operatorInteractionPolicy
      ?? input.interaction_policy ?? sessionInteractionPolicy(retained.metadata.interaction_policy)
    const providerName = input.provider ?? ENVIRONMENT_ID
    const environmentId = input.environment_id ?? ENVIRONMENT_ID
    const contextMessages = input.context_transfer === undefined
      ? []
      : this.contextTransfers.messagesForTurn(
          input.context_transfer,
          options.callerId ?? canonicalCandidateDigest('loopback'),
          {
            provider: providerName,
            environmentId,
            sessionId: id,
            runId,
            executionId,
            model: retained.model,
            profile: config.profile as AgentProfile | undefined,
            ...(retained.cwd ? { cwd: retained.cwd } : {}),
            // A sandbox execution was refused above; retained turns run on the host.
            executionKind: 'host',
          },
        )
    const requestDigest = canonicalCandidateDigest({
      sessionId: id,
      runId,
      executionId,
      provider: providerName,
      environmentId,
      model: retained.model,
      input: normalizeInputParts({ message: input.message, parts: input.parts }),
      interactions,
      ...(input.tool_choice ? { toolChoice: input.tool_choice } : {}),
      turnId: input.turn_id ?? null,
      execution: config.execution ?? null,
      env: config.env ?? null,
      profile: config.profile ?? null,
      mcp: config.mcp ?? null,
      context: config.context ?? null,
      providerOptions: config.providerOptions ?? null,
      metadata: config.metadata,
      contextTransfer: input.context_transfer ?? null,
    })
    if (retained.runId && this.state.hasFinalizationFailure(retained.runId)) {
      throw new RetainedSessionError(
        `native session ${JSON.stringify(id)} has an uncommitted prior turn; its continuation is unknown`,
        409,
        'unknown_session',
      )
    }
    try {
      this.runs.assertAvailable(runId, requestDigest, 'retained')
    } catch (error) {
      if (error instanceof RunIdentityConflictError) {
        throw new RetainedSessionError(error.message, 409, 'run_identity_conflict')
      }
      if (error instanceof RunAdmissionClosedError) {
        throw new RetainedSessionError(error.message, 503, error.code)
      }
      throw error
    }
    const replayed = this.replayedRunAdmission(retained, runId, executionId, providerName, environmentId, requestDigest)
    if (replayed) return replayed
    const turnOptions = await nativeTurnOptions({ backend, parts: input.parts, providerOptions: config.providerOptions,
      cwd: retained.cwd, userHost: retained.metadata.host_configuration === 'user' })
    const existingControl = this.runs.nativeSession(id)
    // A turn whose runner is being started again holds no runner for a moment and is still the active one.
    const activeRun = existingControl?.run ?? (retained.runId ? this.runs.get(retained.runId) : null)
    if (activeRun && !activeRun.snapshot().terminal) {
      throw new RetainedSessionError(
        'a turn is already active; use the steering endpoint for active-run input',
        409,
        'active_run',
      )
    }
    // Its runner is still registered because it was never proven gone, or its events were not all stored.
    if (existingControl?.run.snapshot().status === 'unknown') {
      throw new RetainedSessionError(
        `native session ${JSON.stringify(id)} has a prior turn whose end was not proven; its continuation is unknown`,
        409,
        'unknown_session',
      )
    }
    const reopening = !existingControl && this.state.reopens(retained)
    if (!existingControl && !reopening && (retained.turns > 0 || retained.status === 'running' || retained.status === 'unknown')) {
      this.store.updateRetained(id, { status: 'unknown' })
      throw new RetainedSessionError(
        `native session ${JSON.stringify(id)} was lost across bridge restart; its continuation is unknown`,
        404,
        'unknown_session',
      )
    }
    if (!backend || !isNativeBackend(backend)) {
      throw new RetainedSessionError(
        `backend ${JSON.stringify(retained.backend)} no longer advertises native sessions`,
        501,
        'capability_denied',
      )
    }
    const existingNative = existingControl?.session ?? null
    // The session's runner ended, but a command it had started can outlive it, as on a host that is out of memory.
    const leftSomething = reopening && activeRun ? await activeRun.lostRunnerLeftSomething().catch((cause) => {
      console.error(`[cli-bridge] no new runner starts for retained session ${JSON.stringify(id)}:`, cause)
      throw new RetainedSessionError(
        'the agent stopped, and something it had started is still running, so it was not started again; '
          + 'its conversation is kept, send the message again in a moment',
        409,
        'active_run',
      )
    }) : false
    if (leftSomething) console.error(`[cli-bridge] retained session ${JSON.stringify(id)}: ${KILLED_FROM_OUTSIDE}`)
    await verifyLiveBoundary(existingControl, retained, runId,
      { provider: providerName, environmentId, executionId, requestDigest }, binding, options.onBoundaryVerified)
    let claim: ReturnType<RunRegistry['claim']>
    try {
      claim = this.runs.claim(runId, requestDigest, {
        owner: 'retained',
        model: retained.model,
        sessionId: id,
        executionId,
        provider: providerName,
        environmentId,
        commitCanonicalEvent: (event) =>
          this.store.appendRetainedEvent(id, {
            runId: event.runId,
            eventId: event.eventId,
            sequence: event.sequence,
            ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
            receivedAt: event.receivedAt,
            event: event.event,
          }).envelope,
        onNativeControlLost: ({ reason }) => {
          this.state.recordUnexpectedNativeClose(id, runId, requestDigest, reason)
        },
      })
    } catch (error) {
      if (error instanceof RunIdentityConflictError) {
        throw new RetainedSessionError(error.message, 409, 'run_identity_conflict')
      }
      if (error instanceof RunAdmissionClosedError) {
        throw new RetainedSessionError(error.message, 503, error.code)
      }
      throw error
    }
    let durableClaim: ReturnType<SessionStore['claimRetainedRun']>
    try {
      durableClaim = this.store.claimRetainedRun({
        runId,
        sessionId: id,
        executionId,
        requestDigest,
        provider: providerName,
        environmentId,
        snapshot: unknownRunSnapshot(runId, executionId, requestDigest, id, {
          provider: providerName,
          environmentId,
        }, retained.model),
      })
    } catch (error) {
      if (claim.created) this.runs.releaseClaim(runId, claim.run)
      throw error
    }
    if (durableClaim.kind === 'conflict') {
      if (claim.created) this.runs.releaseClaim(runId, claim.run)
      throw new RetainedSessionError(
        `run ${JSON.stringify(runId)} is already bound to a different request`,
        409,
        'run_identity_conflict',
      )
    }
    if (durableClaim.kind === 'replayed') {
      if (claim.created) this.runs.releaseClaim(runId, claim.run)
      return this.replayedRunAdmission(retained, runId, executionId, providerName, environmentId, requestDigest)!
    }
    const run = claim.run
    if (!claim.created) {
      this.store.updateRetainedRun(runId, requestDigest, run.snapshot())
      return {
        session: this.state.require(id),
        run: run.snapshot(),
        contextBoundary: this.state.require(id).contextBoundary,
      }
    }
    let releaseNativeAttachment: (() => void) | null = null
    let native: NativeSession | null = existingNative
    let nativeOwnedByRun = false
    try {
      // Publish the exact run owner before the first asynchronous startup or
      // transfer step. If either write fails, the catch below terminalizes the
      // in-memory claim before any provider process can be started.
      this.store.updateRetainedRun(runId, requestDigest, run.snapshot())
      this.store.updateRetained(id, { status: 'running', runId })
      releaseNativeAttachment = run.reserveNativeControlAttachment()
      // A runner that was ended to free its slot had the tools and the confinement its first turn gave it, which this turn need not repeat.
      const before = existingControl ? undefined : this.endedLaunches.get(id)
      const launchInput: RetainedTurnInput = before ? {
        ...input,
        runtime_attachments: input.runtime_attachments ?? before.runtime_attachments,
        execution: input.execution ?? before.execution,
      } : input
      const launch: RunnerLaunch = { runtime_attachments: launchInput.runtime_attachments, execution: launchInput.execution }
      const request = this.requestFor(retained, input, prompt, interactions, interactionPolicy,
        before ? this.requestConfig(retained, launchInput) : config, contextMessages,
        options.childLineage)
      await this.admitSubscription?.(request, backend.name, run.signal)
      // Read the working repository before the harness runs, so commits made by this turn are told from earlier ones.
      await this.changes?.begin({
        sessionId: id,
        backend: retained.backend,
        turnId: input.turn_id ?? executionId,
        runId,
        cwd: retained.cwd,
        priorTurns: retained.turns,
        nativeSessionId: () => this.store.getRetained(id)?.internalId ?? run.nativeSession()?.providerSessionId() ?? null,
      }, run)
      // Bind the live child to its host endpoints even when no coordinator is present.
      const hasEndpoint = Object.values(request.runtime_attachments?.mcp ?? {}).some(server => /^http:/iu.test(server.url ?? ''))
      const needsBinding = request.runtimeCoordinationBearer !== undefined || (hasEndpoint && this.prepareNativeCoordination)
      const coordination = needsBinding ? canonicalCandidateDigest({
        bearer: request.runtimeCoordinationBearer ?? null,
        attachments: request.runtime_attachments ?? null,
      }) : undefined
      const startRunner = async (record: RetainedSessionRecord): Promise<NativeSession> => {
        let releaseCoordination: (() => void) | undefined
        if (coordination !== undefined) {
          if (!this.prepareNativeCoordination) {
            throw new RetainedSessionError('retained Runtime coordination is unavailable', 501, 'capability_denied')
          }
          releaseCoordination = await this.prepareNativeCoordination(request, backend.name, run.signal)
        }
        try {
          const journal = backend.name === 'codex' || backend.name === 'claude-code'
          if (journal) request.jailSpec ??= this.resolveNativeJail?.(request, backend.name)
          const root = (journal || backend.name === 'opencode') && process.platform === 'linux' && this.rawCaptureDir
          const observe = journal ? this.observeJournal : undefined
          const capture = root || observe ? { ...(root && { root }), observe, snapshot: run.snapshot() } : undefined
          const started = await backend.startNativeSession(request, sessionRecordFor(record), run.signal, capture)
          run.setNativeControl(started)
          nativeOwnedByRun = true
          this.launches.set(started, launch)
          this.endedLaunches.delete(id)
          // A new runner takes the controls the session changed mid-session, before its first prompt.
          for (const [control, value] of recordedRunnerControls(record.metadata)) {
            if (!started.set) throw new RetainedSessionError(`backend ${JSON.stringify(record.backend)} cannot re-apply the session's ${control}`, 501, 'capability_denied')
            await started.set(control, value)
          }
          if (releaseCoordination && coordination !== undefined) {
            const release = releaseCoordination
            this.nativeCoordination.set(started, coordination)
            void started.whenClosed().then(release, release).catch(() => {
              console.error('[cli-bridge] unable to release a retained coordination binding')
            })
          }
          return started
        } catch (error) {
          releaseCoordination?.()
          throw error
        }
      }
      try {
        if (!native) {
          native = await startRunner(retained)
        } else {
          if (this.nativeCoordination.get(native) !== coordination) {
            throw new RetainedSessionError('the live native session has a different Runtime coordination binding', 409, 'capability_denied')
          }
          await admitNativeContinuation(request, native, existingControl, run.signal)
          run.setNativeControl(native)
          nativeOwnedByRun = true
        }
      } finally {
        releaseNativeAttachment?.()
        releaseNativeAttachment = null
      }
      if (run.signal.aborted) {
        throw new RetainedSessionError(
          'retained turn was cancelled during native startup or transfer',
          409,
          'cancelled',
        )
      }
      this.store.updateRetained(id, {
        status: 'running',
        runId,
        ...(native.providerSessionId() ? { internalId: native.providerSessionId() } : {}),
        ...(request.profile_materialization_receipt
          ? {
              profileMaterializationReceipt: request.profile_materialization_receipt as unknown as Record<string, unknown>,
            }
          : {}),
      })
      let runner = native
      const content = { next: 0 }
      const pump = run.pumpCanonical(turnAcrossRestarts({
        runner,
        signal: run.signal,
        resumesById: backend.nativeResume === true,
        ...(leftSomething ? { notice: { type: 'warning', code: 'runner_killed_outside', message: KILLED_FROM_OUTSIDE } } : {}),
        turn: (current, restarted) => notingLogin(backend, request, canonicalTurn({
          native: current,
          toolChoice: input.tool_choice,
          // The images reached the runner with the message, which its session already holds.
          turnOptions: restarted ? turnOptions?.permissionMode && { permissionMode: turnOptions.permissionMode } : turnOptions,
          run,
          sessionId: id,
          prompt: restarted ? RESTARTED_RUNNER_PROMPT : prompt,
          backendName: retained.backend,
          providerName,
          environmentId,
          content,
          interactions,
          interactionPolicy,
          answerInteraction: (interaction, decision) => this.answerInteraction(interaction, decision),
        })),
        letGo: (dead) => run.releaseLostNativeControl(dead),
        restart: async (dead) => {
          const release = run.reserveNativeControlAttachment()
          try {
            const nativeSessionId = dead.providerSessionId()
            await this.admitSubscription?.(request, backend.name, run.signal)
            runner = await startRunner({ ...this.state.require(id), internalId: nativeSessionId })
            // Losing the runner marked the session unknown; a close or another run in between wins.
            const latest = this.store.getRetained(id)
            if (latest?.runId !== runId || (latest.status !== 'unknown' && latest.status !== 'running')) {
              throw new Error(`retained session ${JSON.stringify(id)} was closed while its runner was starting again`)
            }
            this.store.updateRetained(id, { status: 'running' })
            return runner
          } finally { release() }
        },
      }))
      const finalization = pump
        .then(() =>
          commitCompletedTurn({
            store: this.store,
            sessionId: id,
            runId,
            requestDigest,
            backend: retained.backend,
            provider: providerName,
            environmentId,
            run,
            native: runner,
            resumesById: backend.nativeResume === true,
          }),
        )
        .catch((error) => {
          const failure = error instanceof Error ? error : new Error(String(error))
          this.state.recordFinalizationFailure(runId, failure)
          this.state.markUnknown(id, runId, requestDigest, run)
          console.error(`[cli-bridge] retained run ${runId} finalization was not durably committed:`, failure)
          throw failure
        })
      this.finalizations.set(runId, finalization)
      void finalization.then(
        () => {
          if (this.finalizations.get(runId) === finalization) this.finalizations.delete(runId)
        },
        () => {
          if (this.finalizations.get(runId) === finalization) this.finalizations.delete(runId)
        },
      )
    } catch (error) {
      releaseNativeAttachment?.()
      return recoverFailedTurnAdmission({
        store: this.store,
        sessionId: id,
        runId,
        requestDigest,
        run,
        error,
        nativeOwnedByRun,
        reopening,
        priorTurns: retained.turns,
        priorRunId: retained.runId,
      })
    }
    const updated = this.state.require(id)
    return { session: updated, run: run.snapshot(), contextBoundary: updated.contextBoundary }
  }

  private replayedRunAdmission(
    retained: RetainedSessionRecord,
    runId: string,
    executionId: string,
    providerName: string,
    environmentId: string,
    requestDigest: string,
  ): RetainedTurnResult | null {
    const admission = this.store.getRetainedRun(runId)
    if (!admission) return null
    if (
      admission.sessionId !== retained.id ||
      admission.executionId !== executionId ||
      admission.requestDigest !== requestDigest ||
      admission.provider !== providerName ||
      admission.environmentId !== environmentId
    ) {
      throw new RetainedSessionError(
        `run ${JSON.stringify(runId)} is already bound to a different request`,
        409,
        'run_identity_conflict',
      )
    }
    const live = this.runs.get(runId)
    if (live) {
      const snapshot = live.snapshot()
      if (snapshot.requestDigest !== requestDigest || snapshot.sessionId !== retained.id) {
        throw new RetainedSessionError(
          `run ${JSON.stringify(runId)} is already bound to a different request`,
          409,
          'run_identity_conflict',
        )
      }
      this.store.updateRetainedRun(runId, requestDigest, snapshot)
      const session = this.state.require(retained.id)
      return { session, run: snapshot, contextBoundary: session.contextBoundary }
    }
    const coordinates = { provider: admission.provider, environmentId: admission.environmentId }
    const persisted = retainedRunSnapshot(
      admission.snapshot,
      runId,
      admission.executionId,
      requestDigest,
      retained.id,
      coordinates,
    )
    const snapshot = persisted.terminal
      ? persisted
      : unknownRunSnapshot(runId, admission.executionId, requestDigest, retained.id, coordinates, persisted.model ?? retained.model)
    if (!persisted.terminal) {
      this.store.updateRetainedRun(runId, requestDigest, snapshot)
      this.store.updateRetained(retained.id, { status: 'unknown', runId })
    }
    const session = this.state.require(retained.id)
    return { session, run: snapshot, contextBoundary: session.contextBoundary }
  }

  private requestFor(
    record: RetainedSessionRecord,
    input: RetainedTurnInput,
    prompt: string,
    interactions: RequestedInteractions,
    interactionPolicy: InteractionPolicy,
    config: RetainedRequestConfig,
    contextMessages: ChatRequest['messages'],
    childLineage?: Readonly<Record<string, string>> | null,
  ): ChatRequest {
    const mode = record.metadata.mode
    return {
      model: record.model,
      messages: [...contextMessages, {
        role: 'user',
        content: input.parts ? normalizeInputParts({ message: input.message, parts: input.parts }) : prompt,
      }],
      session_id: record.id,
      interaction_policy: interactionPolicy,
      interactions,
      ...(record.metadata.host_configuration === 'user' ? { hostConfiguration: 'user' as const } : {}),
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(typeof mode === 'string' ? { mode: mode as ChatRequest['mode'] } : {}),
      ...(config.execution ? { execution: config.execution as ChatRequest['execution'] } : {}),
      // The slot wait is resolved here for the same reason the chat route
      // resolves it: a retained backend holds its slot for the whole live
      // session, so a caller queueing behind one needs its own deadline to
      // reach the spawn seam rather than the executor's 60-second default.
      ...(config.execution?.kind === 'host' && config.execution.acquireTimeoutMs !== undefined
        ? { acquireDeadlineMs: resolveHostAcquireDeadlineMs(config.execution.acquireTimeoutMs) }
        : {}),
      ...(config.env ? { env: config.env } : {}),
      ...(config.runtimeCoordinationBearer ? { runtimeCoordinationBearer: config.runtimeCoordinationBearer } : {}),
      ...(config.context ? { context: config.context } : {}),
      ...(config.providerOptions ? { providerOptions: config.providerOptions } : {}),
      ...(config.profile !== undefined ? { agent_profile: config.profile as ChatRequest['agent_profile'] } : {}),
      ...(config.mcp ? { mcp: config.mcp as ChatRequest['mcp'] } : {}),
      ...(config.runtimeAttachments
        ? { runtime_attachments: { mcp: config.runtimeAttachments } as ChatRequest['runtime_attachments'] }
        : {}),
      ...(Object.keys(config.metadata).length > 0 ? { metadata: config.metadata } : {}),
      ...(childLineage ? { childLineage } : {}),
    }
  }

  private requestConfig(record: RetainedSessionRecord, input: RetainedTurnInput): RetainedRequestConfig {
    let profile = record.metadata.agent_profile
    let mcp = record.metadata.mcp
    if (record.metadata.mcp !== undefined) {
      try {
        mcp = parseSafeRetainedMcp(record.metadata.mcp)
      } catch (error) {
        throw new RetainedSessionError(
          error instanceof Error ? error.message : String(error),
          409,
          'unknown_session',
        )
      }
    }
    if (record.metadata.agent_profile !== undefined) {
      try {
        profile = snapshotRetainedAgentProfile(record.metadata.agent_profile)
      } catch (error) {
        throw new RetainedSessionError(
          error instanceof Error ? error.message : String(error),
          409,
          'unknown_session',
        )
      }
    }
    // Attachments matter at native spawn only; like env, a turn value wins
    // over the persisted create value for the spawn this turn may trigger.
    let runtimeAttachments: Record<string, unknown> | undefined
    try {
      const rawAttachments = input.runtime_attachments ?? record.metadata.runtime_attachments
      runtimeAttachments = rawAttachments === undefined
        ? undefined
        : parseSafeRetainedRuntimeAttachments(rawAttachments).mcp
    } catch (error) {
      throw new RetainedSessionError(
        error instanceof Error ? error.message : String(error),
        input.runtime_attachments === undefined ? 409 : 400,
        input.runtime_attachments === undefined ? 'unknown_session' : 'invalid_request_error',
      )
    }
    const execution = parseRetainedExecution(input.execution ?? record.metadata.execution)
    // The reserved coordination bearer belongs to this live turn, never the retained environment.
    const coordination = takeRuntimeCoordinationBearer(input.env)
    let env: Record<string, string> | undefined
    try {
      const rawEnv = coordination.env ?? record.metadata.env
      env = rawEnv === undefined ? undefined : parseSafeRetainedEnv(rawEnv)
    } catch (error) {
      throw new RetainedSessionError(
        error instanceof Error ? error.message : String(error),
        409,
        'unknown_session',
      )
    }
    let inputMetadata: Record<string, unknown>
    let inputContext: Record<string, unknown>
    let inputProviderOptions: Record<string, unknown>
    try {
      inputMetadata = parseSafeCallerMetadata(input.metadata)
      inputContext = input.context === undefined ? {} : parseSafePublicRecord(input.context, 'retained context')
      inputProviderOptions = input.provider_options === undefined
        ? {}
        : parseSafePublicRecord(input.provider_options, 'retained provider options')
      if (Object.hasOwn(inputProviderOptions, 'outputSchema'))
        throw new Error('outputSchema must be bound when the retained session is created')
    } catch (error) {
      throw new RetainedSessionError(
        error instanceof Error ? error.message : String(error),
        400,
        'invalid_request_error',
      )
    }
    const persistedMetadata = record.metadata.metadata === undefined
      ? {}
      : parsePersistedRecord(record.metadata.metadata, 'retained metadata')
    const persistedContext = record.metadata.context === undefined
      ? {}
      : parsePersistedRecord(record.metadata.context, 'retained context')
    const persistedProviderOptions = record.metadata.provider_options === undefined
      ? {}
      : parsePersistedRecord(record.metadata.provider_options, 'retained provider options')
    const context = { ...persistedContext, ...inputContext }
    const providerOptions = { ...persistedProviderOptions, ...inputProviderOptions }
    const metadata = {
      ...objectRecord(record.metadata, new Set([
        'mode',
        'execution',
        'env',
        'agent_profile',
        'mcp',
        'runtime_attachments',
        'interaction_policy',
        'metadata',
        'context',
        'provider_options',
        RUNNER_CONTROLS_KEY,
      ])),
      ...(persistedMetadata && typeof persistedMetadata === 'object' && !Array.isArray(persistedMetadata) ? persistedMetadata : {}),
      ...inputMetadata,
    }
    return {
      ...(execution ? { execution } : {}),
      ...(env ? { env } : {}),
      ...(coordination.bearer ? { runtimeCoordinationBearer: coordination.bearer } : {}),
      ...(Object.keys(context).length > 0 ? { context } : {}),
      ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(mcp && typeof mcp === 'object' ? { mcp: mcp as Record<string, unknown> } : {}),
      ...(runtimeAttachments ? { runtimeAttachments } : {}),
      metadata,
    }
  }
}

/** Hands /health what the turn's end says of the runner's login. */
async function* notingLogin(backend: Backend, request: ChatRequest, turn: ReturnType<typeof canonicalTurn>): ReturnType<typeof canonicalTurn> {
  for await (const input of turn) {
    if (input.event.type === 'status' && input.event.status === 'completed') noteTurnLogin(backend, request)
    else if (input.event.type === 'status' && input.event.status === 'failed') noteTurnLogin(backend, request, input.event.detail ?? '')
    yield input
  }
}

/** What a turn can give the runner it starts: its tools and its confinement. A live runner keeps them, so a later turn need not say them again. */
type RunnerLaunch = Pick<RetainedTurnInput, 'runtime_attachments' | 'execution'>

interface RetainedRequestConfig {
  execution?: RetainedExecution
  env?: Record<string, string>
  /** Live Runtime coordination only. Excluded from retained metadata and request digests. */
  runtimeCoordinationBearer?: string
  context?: Record<string, unknown>
  providerOptions?: Record<string, unknown>
  profile?: unknown
  mcp?: Record<string, unknown>
  /** Runtime-owned MCP attachments; excluded from every identity digest. */
  runtimeAttachments?: Record<string, unknown>
  metadata: Record<string, unknown>
}

function parseRetainedExecution(value: unknown): RetainedExecution | undefined {
  if (value === undefined) return undefined
  const parsed = retainedExecutionSchema.safeParse(value)
  if (!parsed.success) {
    throw new RetainedSessionError(
      'retained execution configuration is no longer supported by this bridge',
      409,
      'unknown_session',
    )
  }
  return parsed.data
}

function parsePersistedRecord(value: unknown, label: string): Record<string, unknown> {
  try {
    return parseSafePublicRecord(value, label)
  } catch (error) {
    throw new RetainedSessionError(
      error instanceof Error ? error.message : String(error),
      409,
      'unknown_session',
    )
  }
}

function objectRecord(value: Record<string, unknown>, excluded: Set<string>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (excluded.has(key)) continue
    if (retainedPublicRecordSchema.safeParse({ [key]: item }).success) result[key] = item
  }
  return result
}

function sessionRecordFor(record: RetainedSessionRecord): {
  externalId: string
  backend: string
  internalId: string
  cwd: string | null
  turns: number
  createdAt: number
  lastUsedAt: number
  metadata: Record<string, unknown>
} {
  return {
    externalId: record.id,
    backend: record.backend,
    internalId: record.internalId ?? '',
    cwd: record.cwd,
    turns: record.turns,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    metadata: record.metadata,
  }
}

/** Recheck the exact retained invocation before transferring its live process into a new run. */
async function admitNativeContinuation(
  request: ChatRequest,
  native: NativeSession,
  control: ReturnType<RunRegistry['nativeSession']>,
  signal: AbortSignal,
): Promise<void> {
  if (request.subscriptionAdmission) {
    await native.admitSubscription?.(request.subscriptionAdmission)
    request.subscriptionAdmission.require()
  }
  if (!control) throw new RetainedSessionError('native session ownership disappeared before continuation', 409, 'invalid_state')
  // An idle runner on a single-user Bridge gave its executor slot back (turn-commit.ts). It takes one again before
  // it works; when every slot is busy the turn waits its deadline and is refused before anything reaches the runner.
  const resumed = await native.executorSlot?.resume(request.acquireDeadlineMs, signal)
  if (!(await control.run.takeNativeControl(native))) {
    if (resumed) native.executorSlot?.park()
    throw new RetainedSessionError('native session ownership changed before continuation', 409, 'invalid_state')
  }
}

type InteractionPolicy = NonNullable<RetainedTurnInput['interaction_policy']>

function sessionInteractionPolicy(value: unknown): InteractionPolicy {
  return value === 'unattended-allow' || value === 'unattended-deny' ? value : 'interactive'
}

/**
 * Before a turn reuses the live native session, prove that session is at the boundary the caller expects: the
 * durable one, or another boundary of the same run that the caller named (retainedBoundaryBinding). Only the live
 * session can confirm a boundary the durable record does not hold.
 */
async function verifyLiveBoundary(
  control: { run: Run; session: NativeSession } | null,
  retained: RetainedSessionRecord,
  runId: string,
  current: { provider: string; environmentId: string; executionId: string; requestDigest: string },
  binding: RetainedBoundaryBinding | undefined,
  onBoundaryVerified: ((proof: NativeContextBoundaryProof) => void) | undefined,
): Promise<void> {
  if (!control) {
    if (binding?.named) throw staleBoundaryExpectation(binding.durable)
    // A session with no runner is reopened where its last run left it, which is the durable boundary.
    if (binding) onBoundaryVerified?.(binding.durable)
    return
  }
  const inspected = await control.run.inspectNativeControl(control.session, async (native) => {
    // Verify first: an optional call skips evaluating its arguments when there is no listener.
    const proof = await verifyRetainedBoundary(native, retained, runId, current, binding?.named)
    onBoundaryVerified?.(proof)
  })
  if (!inspected) {
    throw new RetainedSessionError('native session ownership changed before continuation', 409, 'invalid_state')
  }
}
