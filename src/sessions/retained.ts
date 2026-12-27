/**
 * Public retained-session facade.
 *
 * Durable state, turn admission, provider control, interaction responses, and
 * event replay each have one owner in `./retained/`. This class only composes
 * those owners and keeps the stable module used by the server and callers.
 */

import {
  agentOutputSchema,
  AgentEnvironmentCapabilitiesSchema,
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
  type ContextTransferResult,
} from '@tangle-network/agent-interface'
import type { Backend, NativeRunnerCommand, NativeSession, NativeSessionBackend, NativeSessionControl } from '../backends/types.js'
import type { BackendRegistry } from '../backends/registry.js'
import { assertProfilePermissions } from '../backends/profile-permissions.js'
import { boundedProbe, resolveRetainedHealthProbeTimeoutMs } from '../backends/health.js'
import {
  type RetainedSessionRecord,
  type RetainedSessionStatus,
  SessionIdentityConflictError,
  ContextTransferSessionPendingError,
  type SessionStore,
} from './store.js'
import { isNativeBackend, readyBackendCapabilities, readyNativeBackend } from './retained/capabilities.js'
import { RUNNER_CONTROLS_KEY, RetainedSessionState, recordedRunnerControls } from './retained/state.js'
import {
  parseCancel,
  parseCreate,
  parseSteer,
  parseTurn,
  type RetainedCreateInput,
  type RetainedTurnInput,
} from './retained/schema.js'
import {
  parseSafeCallerMetadata,
  parseSafeRetainedMcp,
  parseSafeRetainedEnv,
  parseSafeRetainedRuntimeAttachments,
  parseSafePublicRecord,
  snapshotRetainedAgentProfile,
  storedRetainedAgentProfile,
} from './retained/contract.js'
import { RetainedControl } from './retained/control.js'
import { RetainedEvents } from './retained/events.js'
import { RetainedInteractions } from './retained/interactions.js'
import { TurnLanes } from './retained/turn-lane.js'
import { RetainedTurnRunner } from './retained/turns.js'
import { RunnerCommands } from './retained/runner-commands.js'
import { admitNativeResume, nativeSessionsFor, type NativeSessionRow } from './retained/native-sessions.js'
import { RetainedContextTransfers } from './retained/context-transfer.js'
import {
  parseNativeContinuation,
  RetainedNativeContinuation,
  type NativeContinuationResponse,
  type ParsedNativeContinuation,
} from './retained/native-continuation.js'
import {
  RetainedSessionError,
  type DurableRetainedRunSnapshot,
  type RetainedControlAcknowledgement,
  type RetainedSessionServiceOptions,
  type RetainedSessionView,
  type RetainedTurnResult,
  type RetainedContextTransferDestination,
} from './retained/types.js'

/** The permission modes a session may switch its runner to mid-session (http.ts `RUNNER_MODES`). */
const RUNNER_MODES: ReadonlySet<string> = new Set(['default', 'plan'])

const DEFAULT_INPUT_QUEUE_MAX_DEPTH = 16
const DEFAULT_INPUT_QUEUE_TIMEOUT_MS = 30_000

export class RetainedSessionService {
  private readonly store: SessionStore
  private readonly registry: BackendRegistry
  private readonly runs: RetainedSessionServiceOptions['runs']
  private readonly healthProbeTimeoutMs: number
  private readonly hostConfiguration: 'isolated' | 'user'
  private readonly subscriptionsOnly: boolean
  private readonly state: RetainedSessionState
  private readonly turns: RetainedTurnRunner
  private readonly runnerCommands: RunnerCommands
  private readonly control: RetainedControl
  private readonly events: RetainedEvents
  private readonly interactions: RetainedInteractions
  private readonly nativeContinuation: RetainedNativeContinuation
  private readonly contextTransfers: RetainedContextTransfers
  private readonly closures = new Set<string>()
  /** Per-session lanes: a turn and a session control (fork, compact, controls) each hold the session's lane in turn. */
  private readonly lanes: TurnLanes

  constructor(options: RetainedSessionServiceOptions) {
    this.store = options.store
    this.registry = options.registry
    this.runs = options.runs
    this.healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? resolveRetainedHealthProbeTimeoutMs()
    this.hostConfiguration = options.hostConfiguration ?? 'isolated'
    this.subscriptionsOnly = options.subscriptionsOnly ?? false
    const maxDepth =
      options.inputQueueMaxDepth ??
      parseNonNegativeEnv('BRIDGE_RETAINED_INPUT_MAX_QUEUE', DEFAULT_INPUT_QUEUE_MAX_DEPTH)
    const timeoutMs =
      options.inputQueueTimeoutMs ??
      parseNonNegativeEnv('BRIDGE_RETAINED_INPUT_QUEUE_TIMEOUT_MS', DEFAULT_INPUT_QUEUE_TIMEOUT_MS)
    assertQueueOption('input queue depth', maxDepth)
    assertQueueOption('input queue timeout', timeoutMs)
    if (!Number.isFinite(this.healthProbeTimeoutMs) || this.healthProbeTimeoutMs < 0) {
      throw new Error(`invalid retained health probe timeout: ${this.healthProbeTimeoutMs}`)
    }
    this.lanes = new TurnLanes(maxDepth, timeoutMs)

    const resumesById = (name: string): boolean => (this.registry.byName(name) as Partial<NativeSessionBackend> | null)?.nativeResume === true
    this.state = new RetainedSessionState(this.store, this.runs, resumesById)
    this.interactions = new RetainedInteractions(this.store, this.runs)
    this.contextTransfers = new RetainedContextTransfers(
      this.store,
      this.registry,
      this.healthProbeTimeoutMs,
    )
    this.turns = new RetainedTurnRunner({
      store: this.store,
      registry: this.registry,
      runs: this.runs,
      state: this.state,
      lanes: this.lanes,
      isClosing: (id) => this.closures.has(id),
      answerInteraction: (input, decision) => this.interactions.answerInteraction(input, decision),
      contextTransfers: this.contextTransfers,
      interactionPolicy: options.interactionPolicy,
      changes: options.changes,
      admitSubscription: options.admitSubscription,
      prepareNativeCoordination: options.prepareNativeCoordination,
      rawCaptureDir: options.rawCaptureDir,
      observeJournal: options.observeJournal,
      resolveNativeJail: options.resolveNativeJail,
    })
    this.runnerCommands = new RunnerCommands(this.registry, options.resolveNativeJail)
    this.control = new RetainedControl(this.store, this.runs, this.state)
    this.events = new RetainedEvents(this.store, this.runs, this.state)
    this.nativeContinuation = new RetainedNativeContinuation({
      store: this.store,
      runs: this.runs,
      state: this.state,
      turns: this.turns,
    })
  }

  parseCreate(value: unknown): RetainedCreateInput {
    return parseCreate(value)
  }

  parseTurn(value: unknown): RetainedTurnInput {
    return parseTurn(value)
  }

  parseSteer(value: unknown): {
    operationId: string
    message: string
    run: Parameters<RetainedControl['steer']>[1]['run']
  } {
    return parseSteer(value)
  }

  parseCancel(value: unknown): Parameters<RetainedControl['cancel']>[2] {
    return parseCancel(value)
  }

  parseNativeContinuation(value: unknown): ParsedNativeContinuation {
    return parseNativeContinuation(value)
  }

  async capabilities(
    model: string,
    signal?: AbortSignal,
    include: { modelReroutes?: boolean; toolChoiceNone?: boolean } = {},
  ) {
    const { backend, capabilities } = await readyBackendCapabilities({
      registry: this.registry,
      model,
      healthProbeTimeoutMs: this.healthProbeTimeoutMs,
      signal,
    })
    // agent-interface 5.10.28+ declares modelReroutes as a boolean; this document carries it only when asked (#360).
    const { modelReroutes: _unrequested, ...document } = capabilities
    return {
      ...document,
      ...(include.toolChoiceNone && backend.textOnlyTurnRejection && document.retainedControl
        ? { retainedControl: { ...document.retainedControl, toolChoiceNone: true as const } } : {}),
      ...(backend.toolCallSpans ? { toolCallSpans: true } : {}),
      ...(include.modelReroutes && backend.modelReroutes ? { modelReroutes: true } : {}),
    }
  }

  /**
   * What a create's `host_configuration` may ask of this backend on this Bridge, and what it gets when it asks
   * nothing. `user` is offered only by a Bridge started in that mode, for a backend that can start with the host
   * user's setup. The session view names the result; the capability document has no key for it.
   */
  private hostConfigurationFor(backend: Backend): { modes: Array<'isolated' | 'user'>; default: 'isolated' | 'user' } {
    const user = this.hostConfiguration === 'user' && (backend as Partial<NativeSessionBackend>).userHostConfiguration === true
    return { modes: user ? ['isolated', 'user'] : ['isolated'], default: user ? 'user' : 'isolated' }
  }

  async create(input: RetainedCreateInput, signal?: AbortSignal): Promise<RetainedSessionView> {
    if (!input.id && !input.session_id) {
      throw new RetainedSessionError(
        'retained-session creation requires a stable id or session_id',
        400,
        'invalid_request_error',
      )
    }
    if (input.execution?.kind === 'sandbox') {
      throw new RetainedSessionError(
        'retained native sessions cannot execute in a sandbox; use /v1/chat/completions for sandbox execution',
        501,
        'capability_denied',
      )
    }
    let profile: ReturnType<typeof snapshotRetainedAgentProfile> | null = null
    let env: Record<string, string> | undefined
    let mcp: Record<string, unknown> | undefined
    let runtimeAttachments: Record<string, unknown> | undefined
    let context: Record<string, unknown> | undefined
    let providerOptions: Record<string, unknown> | undefined
    try {
      profile = input.agent_profile === undefined ? null : snapshotRetainedAgentProfile(input.agent_profile)
      env = input.env === undefined ? undefined : parseSafeRetainedEnv(input.env)
      mcp = input.mcp === undefined ? undefined : parseSafeRetainedMcp(input.mcp)
      runtimeAttachments = input.runtime_attachments === undefined
        ? undefined
        : parseSafeRetainedRuntimeAttachments(input.runtime_attachments).mcp
      context = input.context === undefined ? undefined : parseSafePublicRecord(input.context, 'retained context')
      providerOptions = input.provider_options === undefined
        ? undefined
        : parseSafePublicRecord(input.provider_options, 'retained provider options')
    } catch (error) {
      throw new RetainedSessionError(
        error instanceof Error ? error.message : String(error),
        400,
        'invalid_request_error',
      )
    }
    const selectedModel = input.model
    const { backend, capabilities } = await readyNativeBackend({
      registry: this.registry,
      model: selectedModel,
      healthProbeTimeoutMs: this.healthProbeTimeoutMs,
      signal,
    })
    assertProfilePermissions(backend, profile, providerOptions?.nativeSessionId === undefined ? 'retained' : 'resume')
    if (providerOptions?.outputSchema !== undefined) {
      if (!agentOutputSchema.safeParse(providerOptions.outputSchema).success) {
        throw new RetainedSessionError(
          'retained outputSchema must be a bounded JSON object schema',
          400,
          'invalid_request_error',
        )
      }
      if (capabilities.structuredOutput?.jsonSchema !== true) {
        throw new RetainedSessionError(
          'this retained backend does not enforce a native JSON schema',
          501,
          'capability_denied',
        )
      }
    }
    const mode = input.mode ?? 'byob'
    if (!backend.nativeModes.includes(mode)) {
      throw new RetainedSessionError(
        `backend ${JSON.stringify(backend.name)} does not support retained sessions in mode ${JSON.stringify(mode)}`,
        501,
        'capability_denied',
      )
    }
    // An explicit `user` is refused where it cannot be honored; an absent field takes what this Bridge and backend offer.
    const offered = this.hostConfigurationFor(backend)
    if (input.host_configuration === 'user' && !offered.modes.includes('user')) {
      throw new RetainedSessionError(
        this.hostConfiguration === 'user'
          ? `backend ${JSON.stringify(backend.name)} cannot start a retained session with the host user's configuration`
          : 'this Bridge runs retained sessions isolated from the host user\'s configuration; start it on loopback with BRIDGE_HOST_CONFIGURATION=user',
        this.hostConfiguration === 'user' ? 501 : 403,
        'capability_denied',
      )
    }
    const hostConfiguration = input.host_configuration ?? offered.default
    if (hostConfiguration === 'user' && input.execution?.kind === 'host' && (input.execution.jail?.mode ?? 'off') !== 'off') {
      throw new RetainedSessionError(
        'host_configuration user cannot run in a jail: the jail hides the user\'s own settings, hooks and memory',
        400,
        'invalid_request_error',
      )
    }
    const resumed = await admitNativeResume({ backend, providerOptions, hostConfiguration, cwd: input.cwd })

    const id = input.id ?? input.session_id!
    let callerMetadata: Record<string, unknown>
    try {
      callerMetadata = parseSafeCallerMetadata(input.metadata)
    } catch (error) {
      throw new RetainedSessionError(
        error instanceof Error ? error.message : String(error),
        400,
        'invalid_request_error',
      )
    }
    if (callerMetadata && typeof callerMetadata === 'object' && RUNNER_CONTROLS_KEY in callerMetadata) {
      // Only POST /v1/sessions/:id/controls records a runner's controls, with its mode allowlist.
      throw new RetainedSessionError(`metadata.${RUNNER_CONTROLS_KEY} is the Bridge's own record of a session's controls`, 400, 'invalid_request_error')
    }
    const metadata: Record<string, unknown> = {
      ...callerMetadata,
      mode,
      ...(input.execution ? { execution: input.execution } : {}),
      ...(env ? { env } : {}),
      ...(mcp ? { mcp } : {}),
      ...(runtimeAttachments ? { runtime_attachments: { mcp: runtimeAttachments } } : {}),
      ...(context ? { context } : {}),
      ...(providerOptions ? { provider_options: providerOptions } : {}),
      ...(profile ? { agent_profile: profile } : {}),
      // The session's default answerer for permission prompts; a turn may name its own.
      ...(input.interaction_policy && input.interaction_policy !== 'interactive'
        ? { interaction_policy: input.interaction_policy }
        : {}),
      // Recorded only for `user`, so a session made before this field existed stays isolated.
      ...(hostConfiguration === 'user' ? { host_configuration: 'user' } : {}),
    }
    // Attachment endpoints are process-ephemeral; a re-create from a
    // restarted dispatcher must match the original create identity.
    const { runtime_attachments: _createAttachments, ...createIdentity } = input
    let created: RetainedSessionRecord
    try {
      created = this.store.createRetained({
        id,
        createRequestDigest: canonicalCandidateDigest({
          ...createIdentity,
          model: selectedModel,
          ...(profile ? { agent_profile: profile } : {}),
          ...(env ? { env } : {}),
          ...(mcp ? { mcp } : {}),
          interaction_policy: input.interaction_policy ?? 'interactive',
          // The digest covers what the caller sent. The mode this Bridge applies to a create that names none is
          // the server's decision: it is recorded in the metadata and shown in the view, never digested, or a
          // caller checking the view against its own request would find another session.
        }),
        backend: backend.name,
        model: selectedModel,
        cwd: input.cwd ?? null,
        metadata,
        capabilities,
      })
    } catch (error) {
      if (error instanceof ContextTransferSessionPendingError) {
        throw new RetainedSessionError(error.message, 409, error.code)
      }
      if (
        error instanceof SessionIdentityConflictError ||
        (error instanceof Error &&
          (/already exists/u.test(error.message) ||
            /UNIQUE constraint failed: retained_sessions\.id/u.test(error.message)))
      ) {
        throw new RetainedSessionError(error.message, 409, 'session_identity_conflict')
      }
      throw error
    }
    // The first turn resumes the runner's own session instead of starting a new one.
    if (resumed) created = this.store.updateRetained(id, { internalId: resumed }) ?? created
    return this.state.view(created)
  }

  list(limit: number): RetainedSessionView[] {
    return this.store.listRetained(limit).map((record) => this.state.view(this.state.require(record.id)))
  }

  get(id: string): RetainedSessionView {
    return this.state.view(this.state.require(id))
  }

  /** Resolves once an ended turn of the session has recorded its outcome and context boundary. */
  async whenRecorded(id: string): Promise<void> {
    await this.turns.whenRecorded(id)
  }

  /** The sessions the model's runner started itself under `cwd`; one is continued with `provider_options.nativeSessionId`. */
  async nativeSessions(model: string | undefined, cwd: string | undefined, limit: number): Promise<NativeSessionRow[]> {
    return await nativeSessionsFor({ registry: this.registry, hostConfiguration: this.hostConfiguration, model, cwd, limit })
  }

  /** The commands the session's runner offers. A turn whose text starts with `/name` runs one. */
  async commands(id: string, signal?: AbortSignal): Promise<NativeRunnerCommand[]> {
    return await this.runnerCommands.list(this.state.require(id), signal, this.state.nativeControl(id)?.session)
  }

  beginTurn(
    id: string,
    input: RetainedTurnInput,
    options: {
      queue?: boolean
      signal?: AbortSignal
      callerId?: string
      childLineage?: Readonly<Record<string, string>> | null
    } = {},
  ): Promise<RetainedTurnResult> {
    // A session made in `user` mode never runs on a Bridge that has since left it (a restart on another bind or mode).
    if (this.store.getRetained(id)?.metadata.host_configuration === 'user' && this.hostConfiguration !== 'user') {
      return Promise.reject(new RetainedSessionError(
        'this session was created with the host user\'s configuration, and this Bridge no longer runs in that mode',
        409,
        'capability_denied',
      ))
    }
    return this.turns.beginTurn(id, input, options)
  }

  transferContext(value: unknown, callerId: string, signal?: AbortSignal): Promise<ContextTransferResult> {
    return this.contextTransfers.transfer(value, callerId, signal)
  }

  lookupContextTransfer(
    operationId: string,
    requestDigest: string,
    callerId: string,
  ): ContextTransferResult | null {
    return this.contextTransfers.lookup(operationId, requestDigest, callerId)
  }

  lookupContextTransferByEnvironment(
    environmentId: string,
    callerId: string,
  ): ContextTransferResult | null {
    return this.contextTransfers.lookupByEnvironment(environmentId, callerId)
  }

  contextMessages(
    value: unknown,
    callerId: string,
    destination: RetainedContextTransferDestination,
  ): import('../backends/types.js').ChatMessage[] {
    return this.contextTransfers.messagesForTurn(value, callerId, destination)
  }

  assertContextSessionDispatch(sessionId: string, callerId: string, dispatch?: { backend: string; hasTransferRequest: boolean; executionKind: 'host' | 'sandbox' }): void {
    this.contextTransfers.assertSessionDispatch(sessionId, callerId, dispatch)
  }

  continueNative(
    id: string,
    input: ParsedNativeContinuation,
    options: { signal?: AbortSignal; callerId?: string; returnOnAdmission?: boolean } = {},
  ): Promise<NativeContinuationResponse> {
    return this.nativeContinuation.continue(id, input.request, input.turn, options)
  }

  steer(
    id: string,
    input: Parameters<RetainedControl['steer']>[1],
    callerId: string,
  ): Promise<{ acknowledgement: RetainedControlAcknowledgement; status: number }> {
    return this.control.steer(id, input, callerId)
  }

  cancel(
    id: string,
    waitMs: number,
    request: Parameters<RetainedControl['cancel']>[2],
    callerId: string,
  ): Promise<{ acknowledgement: RetainedControlAcknowledgement; status: number }> {
    return this.control.cancel(id, waitMs, request, callerId)
  }

  /**
   * Fork the session's runner session into a new retained session `forkId`: the runner opens a session from this
   * one's history, and the new retained session's first turn continues it. This session is unchanged.
   */
  async fork(id: string, forkId: string): Promise<RetainedSessionView> {
    const parent = this.state.require(id), keyed = this.nativeStatePerSession(parent)
    if (keyed) {
      // The runner writes the fork beside its parent, in the parent's state directory; the fork's own runner would
      // look for it in a directory keyed by the fork's id and not find it.
      throw new RetainedSessionError(`backend ${JSON.stringify(parent.backend)} keeps its native session state in a directory keyed by the `
        + `Bridge session${keyed === 'isolated' ? ' under the isolated host configuration' : ''}, so a fork's next turn could not find the forked session`,
      501, 'capability_denied')
    }
    return await this.withIdleRunner(id, 'fork', async (record, session) => {
      if (!session.fork) throw new RetainedSessionError(`backend ${JSON.stringify(record.backend)} cannot fork its runner's session`, 501, 'capability_denied')
      if (this.store.getRetained(forkId)) throw new RetainedSessionError(`retained session ${JSON.stringify(forkId)} already exists`, 409, 'session_identity_conflict')
      const backend = this.registry.byName(record.backend) ?? { name: record.backend }
      assertProfilePermissions(backend, storedRetainedAgentProfile(record.metadata.agent_profile), 'resume')
      const { nativeSessionId } = await session.fork()
      let created: RetainedSessionRecord
      try {
        created = this.store.createRetained({
          id: forkId,
          createRequestDigest: canonicalCandidateDigest({ fork_of: id, parent: record.createRequestDigest, native_session_id: nativeSessionId }),
          backend: record.backend,
          model: record.model,
          cwd: record.cwd,
          metadata: { ...record.metadata, fork_of: id },
          capabilities: record.capabilities,
          profileMaterializationReceipt: record.profileMaterializationReceipt,
        })
      } catch (error) {
        if (error instanceof SessionIdentityConflictError || (error instanceof Error && /already exists|UNIQUE constraint/u.test(error.message)))
          throw new RetainedSessionError(error.message, 409, 'session_identity_conflict')
        throw error
      }
      return this.state.view(this.store.updateRetained(forkId, { internalId: nativeSessionId }) ?? created)
    })
  }

  /** Whether the session's backend keys its native state by the Bridge session id, and under which configuration. */
  private nativeStatePerSession(record: RetainedSessionRecord): 'always' | 'isolated' | null {
    const backend = this.registry.resolve(record.model)
    const keyed = backend && isNativeBackend(backend) ? backend.nativeStatePerSession : undefined
    if (keyed === 'always') return 'always'
    return keyed === 'isolated' && record.metadata.host_configuration !== 'user' ? 'isolated' : null
  }

  /** Compact the runner's context between turns. */
  async compact(id: string): Promise<RetainedSessionView> {
    return await this.withIdleRunner(id, 'compact', async (record, session) => {
      if (!session.compact) throw new RetainedSessionError(`backend ${JSON.stringify(record.backend)} cannot compact its runner's context`, 501, 'capability_denied')
      await session.compact()
      return this.get(id)
    })
  }

  /**
   * Change the runner's model, reasoning effort or permission mode for its next turn, in that order, and record the
   * change on the session so every later runner applies it too. The mode is the runner's default or plan only: a mode
   * that skips the runner's asks would take the operator's interaction policy out of the turn. Under subscriptions
   * only, a model change is refused: the runner's subscription was admitted for the model it was launched with.
   */
  async setControls(id: string, controls: Partial<Record<NativeSessionControl, string>>): Promise<RetainedSessionView> {
    this.state.require(id)
    const changes = (['model', 'effort', 'mode'] as const).filter((control) => controls[control] !== undefined)
    if (changes.length === 0) throw new RetainedSessionError('name at least one of model, effort or mode', 400, 'invalid_request_error')
    if (controls.mode !== undefined && !RUNNER_MODES.has(controls.mode)) {
      throw new RetainedSessionError(`mode ${JSON.stringify(controls.mode)} is refused: a session may switch only to ${[...RUNNER_MODES].join(' or ')}, `
        + 'since a mode that skips the runner\'s asks would bypass the interaction policy', 400, 'capability_denied')
    }
    if (controls.model !== undefined && this.subscriptionsOnly) {
      throw new RetainedSessionError('this Bridge admits subscriptions only, and a runner\'s subscription is admitted for the model it was launched with; '
        + `open a new session with model ${JSON.stringify(controls.model)} instead`, 409, 'subscription_required')
    }
    return await this.withIdleRunner(id, 'change controls', async (record, session) => {
      if (!session.set) throw new RetainedSessionError(`backend ${JSON.stringify(record.backend)} cannot change its runner's controls mid-session`, 501, 'capability_denied')
      const applied: Partial<Record<NativeSessionControl, string>> = Object.fromEntries(recordedRunnerControls(record.metadata))
      try {
        for (const control of changes) {
          await session.set(control, controls[control]!)
          applied[control] = controls[control]!
        }
      } finally {
        // What the runner took is recorded even when a later control was refused: the next runner must match this one.
        this.store.updateRetained(id, { metadata: { ...record.metadata, [RUNNER_CONTROLS_KEY]: applied } })
      }
      return this.get(id)
    })
  }

  /**
   * Run a session control on the session's idle runner while holding the session's lane, as a turn does. A turn
   * posted meanwhile waits in the lane for the control to end, so a control's own model call (Claude's `/compact`)
   * is never overlapped by a turn. A control refuses a running turn as before, and waits out the lane only while the
   * last turn's finalization commits.
   */
  private async withIdleRunner<T>(id: string, action: string,
    run: (record: RetainedSessionRecord, session: NativeSession) => Promise<T>): Promise<T> {
    this.idleRunner(id, action)
    const ticket = await this.lanes.acquire(id, { queue: true })
    try {
      // Checked again with the lane held: a turn queued ahead of this control has run by now.
      const { record, session } = this.idleRunner(id, action)
      return await run(record, session)
    } finally {
      ticket.release()
    }
  }

  /** The session's live runner between turns: a session control needs one, and never races a turn. */
  private idleRunner(id: string, action: string): { record: RetainedSessionRecord; session: NativeSession } {
    const record = this.state.require(id)
    if (record.status === 'closed' || record.status === 'cancelled')
      throw new RetainedSessionError(`retained session ${JSON.stringify(id)} is ${record.status}`, 409, 'invalid_state')
    if (this.state.isAdmitting(id) || this.closures.has(id))
      throw new RetainedSessionError(`a retained turn is being admitted; ${action} waits for it`, 409, 'active_run')
    const control = this.runs.nativeSession(id)
    if (!control || control.session.isClosed())
      throw new RetainedSessionError(`retained session ${JSON.stringify(id)} has no live runner; run a turn first, then ${action}`, 409, 'invalid_state')
    if (!control.run.snapshot().terminal)
      throw new RetainedSessionError(`retained session ${JSON.stringify(id)} has a running turn; ${action} waits for it to end`, 409, 'active_run')
    return { record, session: control.session }
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    await this.turns.awaitFinalizations(timeoutMs)
  }

  async close(id: string): Promise<RetainedSessionView> {
    this.state.require(id)
    if (this.state.isAdmitting(id)) {
      throw new RetainedSessionError('a retained turn is being admitted', 409, 'active_run')
    }
    if (this.closures.has(id)) {
      throw new RetainedSessionError('retained session is already closing', 409, 'invalid_state')
    }
    this.closures.add(id)
    try {
      const control = this.runs.nativeSession(id)
      if (control && !control.run.snapshot().terminal) {
        throw new RetainedSessionError(
          'active retained runs must be cancelled before the session can close',
          409,
          'active_run',
        )
      }
      if (control) {
        try {
          if (!(await control.run.closeNativeControl(control.session))) {
            throw new RetainedSessionError('native session ownership changed before close', 409, 'invalid_state')
          }
        } catch (error) {
          if (error instanceof RetainedSessionError) throw error
          const latestControl = this.runs.nativeSession(id)
          const latest = this.store.getRetained(id)
          if (
            latestControl?.run === control.run &&
            latestControl.session === control.session &&
            latest?.runId === control.run.id &&
            latest.status !== 'closed' &&
            latest.status !== 'cancelled'
          ) {
            this.store.updateRetained(id, { status: 'unknown' })
          }
          throw new RetainedSessionError(
            `native session close failed: ${error instanceof Error ? error.message : String(error)}`,
            502,
            'close_failed',
          )
        }
      }
      if (this.state.require(id).status !== 'closed') this.store.updateRetained(id, { status: 'closed' })
      return this.get(id)
    } finally {
      this.closures.delete(id)
    }
  }

  assertReplayCursor(id: string, afterCursor: number): void {
    this.events.assertSessionCursor(id, afterCursor)
  }

  eventsForSession(
    id: string,
    afterCursor: number,
    signal: AbortSignal,
  ): AsyncIterable<import('./store.js').RetainedEventRecord> {
    return this.events.sessionEvents(id, afterCursor, signal)
  }

  assertRunReplayCursor(runId: string, afterSequence: number): void {
    this.events.assertRunCursor(runId, afterSequence)
  }

  runEvents(
    runId: string,
    afterSequence: number,
    signal: AbortSignal,
  ): AsyncIterable<import('./store.js').RetainedEventRecord> {
    return this.events.runEvents(runId, afterSequence, signal)
  }

  runSnapshot(runId: string): DurableRetainedRunSnapshot | null {
    return this.state.runSnapshot(runId)
  }

  runLastSequence(runId: string): number {
    return this.events.runLastSequence(runId)
  }

  respond(
    value: unknown,
    callerId: string,
    routeBinding?: { runId: string; interactionId: string },
  ): Promise<Awaited<ReturnType<RetainedInteractions['respond']>>> {
    return this.interactions.respond(value, callerId, routeBinding)
  }
}

function assertQueueOption(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid retained ${label}: ${value}`)
}

function parseNonNegativeEnv(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback)
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

export { RetainedSessionError } from './retained/types.js'
export type {
  DurableRetainedRunSnapshot,
  RetainedControlAcknowledgement,
  RetainedSessionServiceOptions,
  RetainedSessionView,
  RetainedTurnResult,
} from './retained/types.js'
export type { RetainedCreateInput, RetainedTurnInput } from './retained/schema.js'
export { mountRetainedSessions } from './retained/http.js'
