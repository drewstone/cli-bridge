import { once } from 'node:events'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { Hono } from 'hono'
import { Database } from '../src/sessions/sqlite.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { Backend, BackendHealth, ChatDelta, ChatRequest, NativeSession, NativeSessionBackend } from '../src/backends/types.js'
import type { SessionRecord, SessionStore } from '../src/sessions/store.js'
import { SessionStore as SqliteSessionStore } from '../src/sessions/store.js'
import { RunRegistry, RunShutdownTimeoutError } from '../src/runs/registry.js'
import { mountRuns } from '../src/routes/runs.js'
import { mountChatCompletions } from '../src/routes/chat-completions.js'
import {
  RetainedSessionService,
  mountRetainedSessions,
} from '../src/sessions/retained.js'
import {
  agentRunCancellationRequestDigest,
  AgentNativeContextContinuationResultSchema,
  agentNativeContextContinuationResultMatchesRequest,
  canonicalCandidateDigest,
  defineAgentProfileSecretRef,
  type InteractionBinding,
  type InteractionAcknowledgement,
  type InteractionRequest,
  type InteractionResponse,
  type InteractionResponseCommand,
  type AgentEnvironmentCapabilities,
  type NativeContextBoundaryProof,
  type NativeContextContinuationRequest,
} from '@tangle-network/agent-interface'
import {
  interactionResponseCommandDigest,
  nativeContextContinuationRequestDigest,
  nativeContextContinuationTurnDigest,
} from '@tangle-network/agent-interface'
import {
  createInteractionOperationSchema,
  MAX_ACKNOWLEDGED_INTERACTION_OPERATIONS,
  RetainedInteractionLedger,
} from '../src/sessions/retained/interaction-store.js'
import {
  RETAINED_MAX_HTTP_BODY_BYTES,
  RETAINED_MAX_TEXT_LENGTH,
  RETAINED_MAX_TURN_MESSAGE_LENGTH,
} from '../src/sessions/retained/schema.js'
import { parseSafePublicRecord } from '../src/sessions/retained/contract.js'

const capabilities: AgentEnvironmentCapabilities = {
  profile: {
    namedProfiles: false,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: true,
    permissions: true,
    mcp: false,
    subagents: false,
    resources: { files: false, instructions: true },
    runtimeUpdate: false,
    validation: true,
  },
  streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
  retainedControl: {
    exactRunIdentity: true,
    resultIdentity: true,
    eventIdentity: true,
    cancellationIdempotency: true,
  },
  nativeContinuation: {
    atomicBoundary: true,
    requestIdempotency: true,
    admissionControl: true,
  },
  sessions: { continue: true, list: true, messages: true },
  interactions: {
    kinds: ['question', 'permission'],
    answerFieldTypes: ['text', 'boolean', 'select'],
    responseScopes: ['interaction'],
    secretAnswers: false,
    concurrentRequests: false,
    replay: true,
    responseIdempotency: true,
  },
  workspace: { read: true, write: true, exec: true, git: true, upload: false, download: false },
  branching: { checkpoint: false, fork: false },
  placement: true,
  usage: true,
  confidential: false,
}

const conditionListeners = new Set<() => void>()
let notifyingConditions = false
let conditionNotificationPending = false

function notifyConditionChanged(): void {
  if (notifyingConditions) {
    conditionNotificationPending = true
    return
  }
  notifyingConditions = true
  try {
    do {
      conditionNotificationPending = false
      for (const listener of [...conditionListeners]) listener()
    } while (conditionNotificationPending)
  } finally {
    notifyingConditions = false
  }
}

class FakeNative implements NativeSession {
  readonly capabilities = capabilities
  private count = 0
  private released = false
  protected response: (() => void) | null = null
  private aborted = false
  responseCalls = 0
  closeCalls = 0
  readonly steers: string[] = []
  readonly prompts: string[] = []
  private latestSteer: string | null = null
  private closed = false
  private readonly closeListeners = new Set<(reason: Error) => void>()

  constructor(private readonly backendName = 'pi') {}

  providerSessionId(): string | null { return `${this.backendName}-fake-session` }

  isClosed(): boolean { return this.closed }

  onClose(listener: (reason: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener(new Error('fake native session closed')))
      return () => {}
    }
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  whenClosed(): Promise<void> {
    if (this.closed) return Promise.resolve()
    return new Promise(resolve => {
      const unsubscribe = this.onClose(() => {
        unsubscribe()
        resolve()
      })
    })
  }

  crash(reason = new Error('fake native process crashed')): void {
    if (this.closed) return
    this.closed = true
    for (const listener of [...this.closeListeners]) listener(reason)
    this.closeListeners.clear()
    notifyConditionChanged()
  }

  async *turn(prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
    this.prompts.push(prompt)
    this.count += 1
    notifyConditionChanged()
    yield { type: 'session', id: `${this.backendName}-fake-session` }
    yield { type: 'agent_start' }
    yield { type: 'turn_start' }
    if (prompt === 'rich') {
      yield {
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reasoning' },
      }
      yield {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_start',
          contentIndex: 1,
          partial: { content: [{ type: 'toolCall', id: 'tool-1', name: 'read_file', arguments: { path: 'README.md' } }] },
        },
      }
      yield { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read_file', args: { path: 'README.md' } }
      yield { type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read_file', args: { path: 'README.md' }, result: 'contents' }
      yield {
        type: 'plan',
        plan: { id: 'plan-1', revision: 1, title: 'Inspect', body: 'Read the file', submittedAt: '2026-08-02T00:00:00.000Z' },
      }
    }
    if (prompt === 'uninstrumented') {
      yield { type: 'extension_ui_request', id: 'native-input', method: 'input', title: 'Question', message: 'Which file?' }
    }
    if (prompt === 'ask' || prompt === 'rich') {
      // Pi registers the interaction before publishing it. The Bridge may answer before the next pull.
      const answered = new Promise<void>(resolve => { this.response = resolve })
      const wake = (): void => this.response?.()
      signal.addEventListener('abort', wake, { once: true })
      try {
        yield {
          type: 'extension_ui_request',
          id: prompt === 'rich' ? 'permission-rich' : 'ui-1',
          method: 'select',
          title: prompt === 'rich'
            ? 'Permission: read_file [cli-bridge-marker:fake-rich]'
            : 'Permission: bash [cli-bridge-marker:fake-ask]',
          options: ['allow_once', 'deny'],
        }
        if (!signal.aborted) await answered
      } finally {
        signal.removeEventListener('abort', wake)
        this.response = null
      }
    }
    if (prompt === 'end-with-ask') {
      yield {
        type: 'extension_ui_request',
        id: 'ui-terminal',
        method: 'select',
        title: 'Permission: bash [cli-bridge-marker:fake-terminal]',
        options: ['allow_once', 'deny'],
      }
    }
    if (prompt === 'identity') yield { type: 'synthetic_observation', provider: this.backendName }
    if (prompt.startsWith('long-native-user-event:')) {
      yield { type: 'message_start', message: { role: 'user', content: prompt } }
    }
    if (this.aborted || signal.aborted) throw new Error('aborted')
    yield {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: this.latestSteer ? `steered-${this.latestSteer}` : `reply-${this.count}`,
      },
    }
    yield { type: 'turn_end', message: { usage: { input: 3, output: 2 } } }
    yield { type: 'agent_end' }
    yield { type: 'agent_settled' }
  }

  steer(prompt: string): Promise<void> {
    this.steers.push(prompt)
    this.latestSteer = prompt
    notifyConditionChanged()
    return Promise.resolve()
  }

  async abort(): Promise<void> {
    this.aborted = true
    notifyConditionChanged()
    this.response?.()
  }

  async respondToNativeInteraction(_id: string, response: Record<string, unknown>): Promise<void> {
    this.responseCalls += 1
    notifyConditionChanged()
    this.response?.()
  }

  async contextBoundary(input: {
    runId: string
    provider: string
    environmentId: string
    sessionId: string
    executionId: string
    requestDigest: string
  }): Promise<NativeContextBoundaryProof | null> {
    return {
      runId: input.runId,
      provider: input.provider,
      environmentId: input.environmentId,
      sessionId: input.sessionId,
      executionId: input.executionId,
      requestDigest: input.requestDigest as `sha256:${string}`,
      boundary: { kind: 'revision', revision: `fake:${this.count}` },
      observedAt: new Date().toISOString(),
    }
  }

  close(): Promise<void> {
    this.closeCalls += 1
    notifyConditionChanged()
    this.crash(new Error('fake native session closed'))
    return Promise.resolve()
  }

  release(): void { this.released = true }
}

class DeferredResponseNative extends FakeNative {
  private readonly responseReady: Promise<void>
  private releaseResponse!: () => void
  responseCompleted = false

  constructor() {
    super()
    this.responseReady = new Promise(resolve => { this.releaseResponse = resolve })
  }

  allowResponse(): void { this.releaseResponse() }

  override async respondToNativeInteraction(): Promise<void> {
    this.responseCalls += 1
    notifyConditionChanged()
    await this.responseReady
    this.responseCompleted = true
    this.response?.()
  }
}

class BeforeNativeResponseFailure extends FakeNative {
  override async respondToNativeInteraction(): Promise<void> {
    this.responseCalls += 1
    notifyConditionChanged()
    this.response?.()
    throw new Error('injected failure before native response effect')
  }
}

class AfterNativeResponseFailure extends FakeNative {
  effectCount = 0

  override async respondToNativeInteraction(): Promise<void> {
    this.responseCalls += 1
    this.effectCount += 1
    notifyConditionChanged()
    this.response?.()
    throw new Error('injected failure after native response effect')
  }
}

class CrashAfterNativeStore extends SqliteSessionStore {
  override recordInteractionEffect(
    operationId: string,
    requestDigest: string,
    responseDigest: string,
  ): ReturnType<SqliteSessionStore['recordInteractionEffect']> {
    void operationId
    void requestDigest
    void responseDigest
    throw new Error('injected crash after native response')
  }

  override markInteractionEffectUnknown(
    operationId: string,
    requestDigest: string,
    responseDigest: string,
    acknowledgement: Parameters<SqliteSessionStore['markInteractionEffectUnknown']>[3],
  ): ReturnType<SqliteSessionStore['markInteractionEffectUnknown']> {
    void operationId
    void requestDigest
    void responseDigest
    void acknowledgement
    throw new Error('injected process loss before unknown acknowledgement')
  }
}

class CrashAfterResolveStore extends SqliteSessionStore {
  override recordInteractionOperation(
    input: Parameters<SqliteSessionStore['recordInteractionOperation']>[0],
  ): ReturnType<SqliteSessionStore['recordInteractionOperation']> {
    if (input.acknowledgement.status === 'accepted') {
      throw new Error('injected crash after interaction resolve')
    }
    return super.recordInteractionOperation(input)
  }
}

class CrashAfterAcknowledgementStore extends SqliteSessionStore {
  private threw = false

  override recordInteractionOperation(
    input: Parameters<SqliteSessionStore['recordInteractionOperation']>[0],
  ): ReturnType<SqliteSessionStore['recordInteractionOperation']> {
    const result = super.recordInteractionOperation(input)
    if (!this.threw && input.acknowledgement.status === 'accepted') {
      this.threw = true
      throw new Error('injected crash after acknowledgement persistence')
    }
    return result
  }
}

class CrashBeforeNativeContinuationSettleStore extends SqliteSessionStore {
  private crashed = false

  override updateRetainedControlOperation(
    operationId: string,
    requestDigest: string,
    acknowledgement: Record<string, unknown>,
  ): ReturnType<SqliteSessionStore['updateRetainedControlOperation']> {
    if (!this.crashed && acknowledgement.status === 'completed') {
      this.crashed = true
      throw new Error('injected crash before native continuation settle')
    }
    return super.updateRetainedControlOperation(operationId, requestDigest, acknowledgement)
  }
}

class DeferredBoundaryNative extends FakeNative {
  private releaseBoundary!: () => void
  private signalBoundaryStarted!: () => void
  readonly boundaryStarted: Promise<void>
  private readonly boundaryReady: Promise<void>

  constructor() {
    super()
    this.boundaryStarted = new Promise(resolve => { this.signalBoundaryStarted = resolve })
    this.boundaryReady = new Promise(resolve => { this.releaseBoundary = resolve })
  }

  allowBoundary(): void { this.releaseBoundary() }

  override async contextBoundary(
    input: Parameters<NativeSession['contextBoundary']>[0],
  ): Promise<NativeContextBoundaryProof | null> {
    this.signalBoundaryStarted()
    await this.boundaryReady
    return await super.contextBoundary(input)
  }
}

class DeferredCloseNative extends FakeNative {
  private releaseClose!: () => void
  private signalCloseStarted!: () => void
  readonly closeStarted: Promise<void>
  private readonly closeReady: Promise<void>
  boundaryDuringCloseCalls = 0

  constructor() {
    super()
    this.closeStarted = new Promise(resolve => { this.signalCloseStarted = resolve })
    this.closeReady = new Promise(resolve => { this.releaseClose = resolve })
  }

  allowClose(): void { this.releaseClose() }

  override contextBoundary(
    input: Parameters<NativeSession['contextBoundary']>[0],
  ): Promise<NativeContextBoundaryProof | null> {
    if (this.closeCalls > 0 && !this.isClosed()) {
      this.boundaryDuringCloseCalls += 1
      return Promise.reject(new Error('boundary inspection overlapped native close'))
    }
    return super.contextBoundary(input)
  }

  override async close(): Promise<void> {
    this.closeCalls += 1
    notifyConditionChanged()
    this.signalCloseStarted()
    await this.closeReady
    this.crash(new Error('fake native session closed'))
  }
}

class CloseFailureContinuationNative extends FakeNative {
  private signalCloseStarted!: () => void
  private signalSecondTurnStarted!: () => void
  private releaseCloseFailure!: () => void
  private releaseSecondTurn!: () => void
  readonly closeStarted: Promise<void>
  readonly secondTurnStarted: Promise<void>
  private readonly closeFailureReady: Promise<void>
  private readonly secondTurnReady: Promise<void>
  private failedClose = false

  constructor() {
    super()
    this.closeStarted = new Promise(resolve => { this.signalCloseStarted = resolve })
    this.secondTurnStarted = new Promise(resolve => { this.signalSecondTurnStarted = resolve })
    this.closeFailureReady = new Promise(resolve => { this.releaseCloseFailure = resolve })
    this.secondTurnReady = new Promise(resolve => { this.releaseSecondTurn = resolve })
  }

  allowCloseFailure(): void { this.releaseCloseFailure() }

  allowSecondTurn(): void { this.releaseSecondTurn() }

  override async *turn(prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
    if (this.prompts.length === 1) {
      this.signalSecondTurnStarted()
      await this.secondTurnReady
    }
    yield* super.turn(prompt, signal)
  }

  override async close(): Promise<void> {
    if (!this.failedClose) {
      this.failedClose = true
      this.closeCalls += 1
      notifyConditionChanged()
      this.signalCloseStarted()
      await this.closeFailureReady
      throw new Error('transient close failure')
    }
    return await super.close()
  }
}

class DeferredSecondTurnNative extends FakeNative {
  private signalSecondTurnStarted!: () => void
  private releaseSecondTurn!: () => void
  readonly secondTurnStarted: Promise<void>
  private readonly secondTurnReady: Promise<void>

  constructor() {
    super()
    this.secondTurnStarted = new Promise(resolve => { this.signalSecondTurnStarted = resolve })
    this.secondTurnReady = new Promise(resolve => { this.releaseSecondTurn = resolve })
  }

  allowSecondTurn(): void { this.releaseSecondTurn() }

  override async *turn(prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
    if (this.prompts.length === 1) {
      this.signalSecondTurnStarted()
      await Promise.race([this.secondTurnReady, waitForAbort(signal)])
    }
    yield* super.turn(prompt, signal)
  }
}

class HangingNative extends FakeNative {
  override async *turn(_prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
    yield { type: 'session', id: 'pi-hanging' }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(new Error('aborted'))
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      void resolve
    })
  }
}

class NeverClosingNative extends FakeNative {
  override close(): Promise<void> { return new Promise(() => {}) }
}

class RejectingCloseNative extends FakeNative {
  override close(): Promise<void> {
    this.closeCalls += 1
    return Promise.reject(new Error('injected native cleanup failure'))
  }
}

class RejectingAbortNative extends FakeNative {
  override abort(): Promise<void> { return Promise.reject(new Error('injected native abort failure')) }
}

class RejectingAbortAndCloseNative extends RejectingCloseNative {
  override abort(): Promise<void> { return Promise.reject(new Error('injected native abort failure')) }
}

class FailOnceCloseNative extends FakeNative {
  override close(): Promise<void> {
    if (this.closeCalls === 0) {
      this.closeCalls += 1
      notifyConditionChanged()
      return Promise.reject(new Error('transient close failure'))
    }
    return super.close()
  }
}

class SyncThrowWhenClosedNative extends FakeNative {
  override whenClosed(): Promise<void> { throw new Error('synchronous whenClosed failure') }
}

class FailOnceUnexpectedCleanupNative extends FakeNative {
  whenClosedCalls = 0

  override whenClosed(): Promise<void> {
    this.whenClosedCalls += 1
    notifyConditionChanged()
    if (this.whenClosedCalls === 1) return Promise.reject(new Error('unexpected-close cleanup failed'))
    return super.whenClosed()
  }
}

class PrematureNative extends FakeNative {
  override async *turn(_prompt: string, _signal: AbortSignal): AsyncIterable<unknown> {
    yield { type: 'session', id: 'pi-premature' }
    yield {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'partial' },
    }
  }
}

class UnverifiedNative extends FakeNative {
  override contextBoundary(): Promise<null> { return Promise.resolve(null) }
}

class FreshBoundaryNative extends FakeNative {
  private boundaryObservations = 0

  override async contextBoundary(
    input: Parameters<NativeSession['contextBoundary']>[0],
  ): Promise<NativeContextBoundaryProof | null> {
    const proof = await super.contextBoundary(input)
    if (!proof) return null
    this.boundaryObservations += 1
    return {
      ...proof,
      observedAt: new Date(Date.parse(proof.observedAt) + this.boundaryObservations).toISOString(),
    }
  }
}

class FakeNativeBackend implements NativeSessionBackend {
  readonly nativeModes = ['byob'] as const
  readonly natives: FakeNative[] = []
  readonly requests: ChatRequest[] = []
  constructor(
    private readonly makeNative: () => FakeNative = () => new FakeNative(),
    readonly name = 'pi',
  ) {}
  matches(model: string): boolean { return model === this.name || model.startsWith(`${this.name}/`) }
  nativeCapabilities(): AgentEnvironmentCapabilities { return capabilities }
  health(): Promise<BackendHealth> { return Promise.resolve({ name: this.name, state: 'ready' }) }
  async startNativeSession(req: ChatRequest): Promise<NativeSession> {
    req.profile_materialization_receipt = {
      schema: 'cli-bridge.profile-materialization.v2',
      effectiveProfileDigest: ('sha256:' + 'b'.repeat(64)) as `sha256:${string}`,
      harness: this.name,
      provider: null,
      model: req.model,
      reasoningEffort: { requested: null, applied: null },
      workspacePlanDigest: ('sha256:' + 'a'.repeat(64)) as `sha256:${string}`,
      files: [],
      unsupported: [],
    }
    this.requests.push(structuredClone(req))
    const native = this.makeNative()
    this.natives.push(native)
    return native
  }
  async *chat(_req: ChatRequest, _session: SessionRecord | null, _signal: AbortSignal): AsyncIterable<ChatDelta> {
    yield { content: 'one-shot', finish_reason: 'stop' }
  }
}

class DeferredStartNativeBackend extends FakeNativeBackend {
  private signalStart!: () => void
  private releaseStart!: () => void
  readonly startEntered: Promise<void>
  private readonly startReady: Promise<void>

  constructor(makeNative: () => FakeNative = () => new FakeNative()) {
    super(makeNative)
    this.startEntered = new Promise(resolve => { this.signalStart = resolve })
    this.startReady = new Promise(resolve => { this.releaseStart = resolve })
  }

  allowStart(): void { this.releaseStart() }

  override async startNativeSession(req: ChatRequest): Promise<NativeSession> {
    this.signalStart()
    await this.startReady
    return await super.startNativeSession(req)
  }
}

class NotReadyNativeBackend extends FakeNativeBackend {
  override health(): Promise<BackendHealth> {
    return Promise.resolve({ name: this.name, state: 'unavailable', detail: 'fake backend is still starting' })
  }
}

class HangingNativeBackend extends FakeNativeBackend {
  starts = 0
  active = 0
  aborts = 0

  override async health(signal?: AbortSignal): Promise<BackendHealth> {
    this.starts += 1
    this.active += 1
    notifyConditionChanged()
    return await new Promise(resolve => {
      const onAbort = (): void => {
        this.aborts += 1
        this.active -= 1
        notifyConditionChanged()
        resolve({ name: this.name, state: 'unavailable', detail: 'cancelled' })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }
}

class OneShotBackend implements Backend {
  constructor(readonly name = 'one-shot') {}
  matches(model: string): boolean { return model === this.name || model.startsWith(`${this.name}/`) }
  health(): Promise<BackendHealth> { return Promise.resolve({ name: this.name, state: 'ready' }) }
  async *chat(): AsyncIterable<ChatDelta> { yield { content: 'ok', finish_reason: 'stop' } }
}

function watchStoreMutations(store: SessionStore): void {
  const target = store as unknown as Record<string, (...args: never[]) => unknown>
  const methods = [
    'appendRetainedEvent',
    'beginInteractionOperation',
    'recordInteractionEffect',
    'recordInteractionOperation',
    'markInteractionEffectUnknown',
    'recordRetainedControlOperation',
    'updateRetainedControlOperation',
    'updateRetainedRun',
    'updateRetained',
  ] as const
  for (const name of methods) {
    const original = target[name]
    if (!original) throw new Error(`missing store mutation ${name}`)
    const bound = original.bind(store)
    target[name] = (...args): unknown => {
      const result = bound(...args)
      notifyConditionChanged()
      return result
    }
  }
}

function setup(
  backend: Backend,
  existingDir?: string,
  serviceOptions: {
    inputQueueMaxDepth?: number
    inputQueueTimeoutMs?: number
    healthProbeTimeoutMs?: number
  } = {},
  storeOverride?: SessionStore,
): {
  app: Hono
  service: RetainedSessionService
  store: SessionStore
  runs: RunRegistry
  dir: string
  unwatch(): void
} {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'cli-bridge-retained-'))
  const store = storeOverride ?? new SqliteSessionStore(dir)
  watchStoreMutations(store)
  const runs = new RunRegistry({ replayRetentionMs: 60_000, identityRetentionMs: 60_000 })
  const runUnsubscribes: Array<() => void> = []
  const claim = runs.claim.bind(runs)
  runs.claim = ((...args: Parameters<RunRegistry['claim']>) => {
    const result = claim(...args)
    runUnsubscribes.push(result.run.subscribeCanonical(notifyConditionChanged))
    notifyConditionChanged()
    return result
  }) as RunRegistry['claim']
  const registry = new (class {
    readonly backends = [backend]
    resolve(model: string): Backend | null { return this.backends.find(item => item.matches(model)) ?? null }
    byName(name: string): Backend | null { return this.backends.find(item => item.name === name) ?? null }
  })()
  const service = new RetainedSessionService({ store, registry: registry as never, runs, ...serviceOptions })
  const app = new Hono()
  mountRetainedSessions(app, service)
  mountRuns(app, { runs, retainedRuns: service, retainedStore: store })
  mountChatCompletions(app, { registry: registry as never, sessions: store, retainedRuns: store, runs })
  return {
    app,
    service,
    store,
    runs,
    dir,
    unwatch(): void {
      for (const unsubscribe of runUnsubscribes.splice(0)) unsubscribe()
    },
  }
}

const cleanup = async (fixture: ReturnType<typeof setup>): Promise<void> => {
  await fixture.runs.shutdown(1_000)
  await fixture.service.shutdown(1_000).catch(() => {})
  fixture.unwatch()
  fixture.store.close()
  rmSync(fixture.dir, { recursive: true, force: true })
}

async function json(response: Response): Promise<Record<string, any>> {
  return await response.json() as Record<string, any>
}

function cancellationBody(
  fixture: ReturnType<typeof setup>,
  sessionId: string,
  operationId: string,
  reason?: string,
): string {
  const runId = fixture.store.getRetained(sessionId)?.runId
  if (!runId) throw new Error(`session ${sessionId} has no active run`)
  const admission = fixture.store.getRetainedRun(runId)
  if (!admission) throw new Error(`run ${runId} has no durable admission`)
  const material = {
    operationId,
      run: {
        runId,
        provider: admission.provider,
        environmentId: admission.environmentId,
        sessionId,
        executionId: admission.executionId,
        requestDigest: admission.requestDigest as `sha256:${string}`,
    },
    ...(reason ? { reason } : {}),
  }
  return JSON.stringify({
    ...material,
    requestDigest: agentRunCancellationRequestDigest(material),
  })
}

function steerRequest(
  fixture: ReturnType<typeof setup>,
  sessionId: string,
  operationId: string,
  message: string,
): { operationId: string; message: string; run: { runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: `sha256:${string}` } } {
  const runId = fixture.store.getRetained(sessionId)?.runId
  if (!runId) throw new Error(`session ${sessionId} has no active run`)
  const admission = fixture.store.getRetainedRun(runId)
  const record = fixture.store.getRetained(sessionId)
  if (!admission || !record) throw new Error(`run ${runId} has no durable admission`)
  return {
    operationId,
    message,
    run: {
      runId,
      provider: admission.provider,
      environmentId: admission.environmentId,
      sessionId,
      executionId: admission.executionId,
      requestDigest: admission.requestDigest as `sha256:${string}`,
    },
  }
}

function turnBody(
  identity: string,
  input: Record<string, unknown>,
): string {
  return JSON.stringify({
    ...input,
    run_id: `run-${identity}`,
    execution_id: `execution-${identity}`,
  })
}

function nativeContinuationRequest(
  fixture: ReturnType<typeof setup>,
  sessionId: string,
  operationId: string,
  prompt: string,
  expectedBoundary?: NativeContextBoundaryProof,
  sourceRun?: NativeContextContinuationRequest['run'],
): { request: NativeContextContinuationRequest; turn: { prompt: string } } {
  const record = fixture.store.getRetained(sessionId)
  if (!record?.runId) throw new Error(`session ${sessionId} has no retained run`)
  const admission = fixture.store.getRetainedRun(record.runId)
  if (!admission) throw new Error(`run ${record.runId} has no durable admission`)
  const boundary = expectedBoundary ?? record.contextBoundary as NativeContextBoundaryProof
  const run = sourceRun ?? {
    runId: admission.runId,
    provider: admission.provider,
    environmentId: admission.environmentId,
    sessionId,
    executionId: admission.executionId,
    requestDigest: admission.requestDigest as `sha256:${string}`,
  }
  const turn = { prompt }
  const material = {
    operationId,
    turnDigest: nativeContextContinuationTurnDigest(turn),
    run,
    expectedBoundary: boundary,
  }
  const request = {
    ...material,
    requestDigest: nativeContextContinuationRequestDigest(material),
  }
  return {
    request,
    turn,
  }
}

function nativeContinuationRunId(operationId: string): string {
  return `native-continuation:${canonicalCandidateDigest({ operationId })}`
}

function nativeContinuationBody(input: ReturnType<typeof nativeContinuationRequest>): string {
  return JSON.stringify(input)
}

function successfulNativeOutcome(
  value: ReturnType<typeof AgentNativeContextContinuationResultSchema.parse>,
): Extract<ReturnType<typeof AgentNativeContextContinuationResultSchema.parse>, { result: unknown }> {
  if (!('result' in value) || !('controlRef' in value)) throw new Error('expected an accepted native continuation')
  return value
}

function interactionCommand(
  operationId: string,
  request: InteractionRequest,
  response: InteractionResponse,
  bindingOverrides: Partial<InteractionBinding> = {},
): InteractionResponseCommand {
  const binding: InteractionBinding = {
    ...request.binding,
    requestDigest: request.requestDigest,
    ...bindingOverrides,
  }
  return {
    operationId,
    binding,
    response,
    commandDigest: interactionResponseCommandDigest({ binding, response }),
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  if (predicate()) return
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      conditionListeners.delete(check)
      if (error) reject(error)
      else resolve()
    }
    const check = (): void => {
      try {
        if (predicate()) finish()
      } catch (error) {
        finish(error)
      }
    }
    conditionListeners.add(check)
    check()
  })
}

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
}

async function nextTimerTurn(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 0))
}

async function waitForChildExit(child: ChildProcessWithoutNullStreams): Promise<[number | null, NodeJS.Signals | null]> {
  if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode]
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>
  if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode]
  return await exited
}

async function stopChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): Promise<void> {
  const exited = waitForChildExit(child)
  if (child.exitCode === null && child.signalCode === null) child.kill(signal)
  await exited
}

async function waitForChildOutput(child: ChildProcessWithoutNullStreams, marker: string): Promise<string> {
  let output = ''
  let errors = ''
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      child.stdout.off('data', onOutput)
      child.stderr.off('data', onErrorOutput)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve()
    }
    const onOutput = (chunk: Buffer): void => {
      output += chunk.toString()
      if (output.includes(marker)) finish()
    }
    const onErrorOutput = (chunk: Buffer): void => { errors += chunk.toString() }
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      finish(new Error(`child exited before ${JSON.stringify(marker)}: code=${code} signal=${signal} output=${output} error=${errors}`))
    }
    const onError = (error: Error): void => { finish(error) }
    child.stdout.on('data', onOutput)
    child.stderr.on('data', onErrorOutput)
    child.once('exit', onExit)
    child.once('error', onError)
  })
  return output
}

describe('retained Agent Interface sessions', () => {
  let fixture: ReturnType<typeof setup> | null = null
  afterEach(async () => { if (fixture) await cleanup(fixture); fixture = null })

  it('reports retained capabilities for an exact model without creating a session', async () => {
    fixture = setup(new FakeNativeBackend())
    const response = await fixture.app.request('/v1/capabilities?model=pi%2Ftest')
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({
      streaming: { live: true, replay: true, detach: true },
      retainedControl: {
        exactRunIdentity: true,
        resultIdentity: true,
        eventIdentity: true,
        cancellationIdempotency: true,
      },
      sessions: { continue: true, list: true, messages: true },
    })
    expect(fixture.store.listRetained(10)).toEqual([])

    const missing = await fixture.app.request('/v1/capabilities')
    expect(missing.status).toBe(400)
  })

  it('requires a permission mode commitment before admitting a restricted profile', async () => {
    fixture = setup(new FakeNativeBackend(undefined, 'example'))
    const created = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'restricted',
        model: 'example/test',
        agent_profile: { name: 'restricted', permissions: { edit: 'deny' } },
      }),
    })
    expect(created.status).toBe(501)
    expect(await json(created)).toMatchObject({
      error: { type: 'capability_denied', message: expect.stringMatching(/example.*permissions/) },
    })
    const listed = await fixture.app.request('/v1/sessions')
    expect((await json(listed)).data).toEqual([])
  })

  it('checks the inherited profile before forking a native session that would have to resume', async () => {
    let forkCalls = 0
    const native = Object.assign(new FakeNative(), {
      async fork() { forkCalls += 1; return { nativeSessionId: 'native-child' } },
    })
    const backend = Object.assign(new FakeNativeBackend(() => native), {
      profilePermissionRejection: (_profile: unknown, path: string) => path === 'resume' ? 'requires a fresh session' : undefined,
    })
    fixture = setup(backend)
    const parent = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'parent', model: 'pi/test', agent_profile: { name: 'review', permissions: { edit: 'deny' } } }),
    })
    expect(parent.status, await parent.clone().text()).toBe(201)
    const run = fixture.runs.claim('parent-run', 'sha256:' + 'a'.repeat(64), { owner: 'retained', sessionId: 'parent' }).run
    run.setNativeControl(native)
    await run.pumpCanonical((async function* () {
      yield { event: { type: 'status' as const, status: 'completed' as const } }
    })())
    const fork = await fixture.app.request('/v1/sessions/parent/fork', {
      method: 'POST', body: JSON.stringify({ id: 'child' }),
    })
    expect(fork.status, await fork.clone().text()).toBe(501)
    expect(await json(fork)).toMatchObject({ error: { message: 'requires a fresh session', type: 'capability_denied' } })
    expect(forkCalls).toBe(0)
    expect(fixture.store.getRetained('child')).toBeNull()
  })

  it.each(['opencode', 'claude-code', 'codex', 'kimi-code'])('reports the generic durable capability contract for ready %s routes', async (backendName) => {
    fixture = setup(new OneShotBackend(backendName))
    const response = await fixture.app.request(`/v1/capabilities?model=${encodeURIComponent(`${backendName}/test`)}`)
    expect(response.status).toBe(200)
    const capabilities = await json(response)
    expect(capabilities).toMatchObject({
      profile: {
      namedProfiles: false,
      systemPrompt: { replace: true, append: true },
      instructions: true,
      tools: true,
      // codex maps neither a verified permission policy nor a subagent mechanism
      permissions: backendName !== 'codex',
      mcp: true,
      subagents: backendName !== 'codex',
        resources: {
          files: true,
          instructions: true,
          tools: true,
          skills: true,
          agents: true,
          commands: true,
        },
        modes: true,
        validation: true,
      },
      streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
      sessions: { continue: true, list: false, messages: false },
      retainedControl: {
        exactRunIdentity: true,
        resultIdentity: true,
        eventIdentity: true,
        cancellationIdempotency: true,
      },
      workspace: { read: false, write: false, exec: false, git: false, upload: false, download: false },
      branching: { checkpoint: false, fork: false },
      placement: true,
      usage: true,
      observation: {
        identity: true,
        lifecycle: true,
        endpoint: true,
        placement: true,
        resources: false,
        resourceUse: false,
        modelUsage: true,
        computeBilling: false,
        accountUsage: false,
      },
    })
    expect(capabilities).not.toHaveProperty('nativeContinuation')
    expect(capabilities).not.toHaveProperty('interactions')
    expect(capabilities).not.toHaveProperty('toolCallSpans')
    expect(capabilities).not.toHaveProperty('modelReroutes')
  })

  it('declares toolCallSpans only for a backend whose stream reports a call at its start and end', async () => {
    fixture = setup(Object.assign(new OneShotBackend('opencode'), { toolCallSpans: true }))
    const response = await fixture.app.request('/v1/capabilities?model=opencode%2Ftest')
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({ toolCallSpans: true, streaming: { live: true } })
  })

  it('refuses retained capability discovery and creation until native health is ready', async () => {
    fixture = setup(new NotReadyNativeBackend())
    const capabilitiesResponse = await fixture.app.request('/v1/capabilities?model=pi%2Ftest')
    expect(capabilitiesResponse.status).toBe(503)
    expect(await json(capabilitiesResponse)).toMatchObject({ error: { type: 'backend_not_ready' } })
    const createResponse = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'not-ready', model: 'pi/test' }),
    })
    expect(createResponse.status).toBe(503)
    expect(await json(createResponse)).toMatchObject({ error: { type: 'backend_not_ready' } })
    expect(fixture.store.listRetained(10)).toEqual([])
  })

  it('bounds and shares retained readiness across capability and creation requests', async () => {
    const backend = new HangingNativeBackend()
    fixture = setup(backend, undefined, { healthProbeTimeoutMs: 25 })
    const responses = await Promise.all([
      fixture.app.request('/v1/capabilities?model=pi%2Ftest'),
      fixture.app.request('/v1/capabilities?model=pi%2Ftest'),
      fixture.app.request('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({ id: 'bounded-create', model: 'pi/test' }),
      }),
    ])

    expect(responses.map(response => response.status)).toEqual([503, 503, 503])
    expect(backend).toMatchObject({ starts: 1, active: 0, aborts: 1 })
    expect(fixture.store.listRetained(10)).toEqual([])
  })

  it('propagates caller cancellation into retained readiness', async () => {
    const backend = new HangingNativeBackend()
    fixture = setup(backend, undefined, { healthProbeTimeoutMs: 10_000 })
    const controller = new AbortController()
    const response = fixture.app.request('/v1/capabilities?model=pi%2Ftest', {
      signal: controller.signal,
    })
    await waitFor(() => backend.active === 1)
    controller.abort(new Error('caller disconnected'))

    expect((await response).status).toBe(503)
    expect(backend).toMatchObject({ starts: 1, active: 0, aborts: 1 })
  })

  it('rejects unsupported retained modes before creating durable state', async () => {
    const backend = new FakeNativeBackend()
    fixture = setup(backend)
    for (const mode of ['hosted-safe', 'hosted-sandboxed']) {
      const response = await fixture.app.request('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({ id: `unsupported-${mode}`, model: 'pi/test', mode }),
      })
      expect(response.status).toBe(501)
      expect(await json(response)).toMatchObject({ error: { type: 'capability_denied' } })
    }
    expect(fixture.store.listRetained(10)).toEqual([])
    expect(backend.natives).toEqual([])
  })

  it('persists the exact create request digest for safe lost-response recovery', async () => {
    fixture = setup(new FakeNativeBackend())
    const request = { id: 'create-retry', model: 'pi/test', cwd: '/tmp/project' }
    const created = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify(request),
    })
    expect(created.status).toBe(201)
    const expectedDigest = canonicalCandidateDigest({
      ...request,
      interaction_policy: 'interactive',
    })
    expect((await json(created)).create_request_digest).toBe(expectedDigest)
    expect(fixture.store.getRetained(request.id)?.createRequestDigest).toBe(expectedDigest)

    const changed = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ ...request, cwd: '/tmp/other' }),
    })
    expect(changed.status).toBe(409)
    const recovered = await fixture.app.request(`/v1/sessions/${request.id}`)
    expect(recovered.status).toBe(200)
    expect((await json(recovered)).create_request_digest).toBe(expectedDigest)
  })

  it('rejects retained creates and turns that omit caller-owned retry identities', async () => {
    fixture = setup(new FakeNativeBackend())
    const missingSessionId = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ model: 'pi/test' }),
    })
    expect(missingSessionId.status).toBe(400)

    expect((await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'identity-required', model: 'pi/test' }),
    })).status).toBe(201)
    const missingRunId = await fixture.app.request('/v1/sessions/identity-required/turns', {
      method: 'POST',
      body: JSON.stringify({ message: 'must be retry-safe' }),
    })
    expect(missingRunId.status).toBe(400)
    expect(fixture.store.getRetained('identity-required')?.runId).toBeNull()
  })

  it('rejects a false-valued unsupported interaction declaration before native startup', async () => {
    const backend = new FakeNativeBackend()
    fixture = setup(backend)
    await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'false-interaction-posture', model: 'pi/test' }),
    })

    const response = await fixture.app.request('/v1/sessions/false-interaction-posture/turns', {
      method: 'POST',
      body: turnBody('false-unsupported-interaction', {
        message: 'must fail before spawn',
        interactions: { plan: false },
      }),
    })
    expect(response.status).toBe(400)
    expect(await json(response)).toMatchObject({ error: { type: 'capability_denied' } })
    expect(backend.natives).toEqual([])
  })

  it('rejects both API orderings when one session id crosses session types', async () => {
    fixture = setup(new FakeNativeBackend())
    expect((await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'retained-first', model: 'pi/test' }),
    })).status).toBe(201)
    const legacyAfterRetained = await fixture.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'pi/test',
        messages: [{ role: 'user', content: 'must conflict' }],
        session_id: 'retained-first',
        run_id: 'legacy-after-retained',
      }),
    })
    expect(legacyAfterRetained.status).toBe(409)
    expect((await json(legacyAfterRetained)).error.type).toBe('session_identity_conflict')

    const legacyFirst = await fixture.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'pi/test',
        messages: [{ role: 'user', content: 'reserve legacy identity' }],
        session_id: 'legacy-first',
        run_id: 'legacy-first-run',
      }),
    })
    expect(legacyFirst.status).toBe(200)
    const retainedAfterLegacy = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'legacy-first', model: 'pi/test' }),
    })
    expect(retainedAfterLegacy.status).toBe(409)
    expect((await json(retainedAfterLegacy)).error.type).toBe('session_identity_conflict')
  })

  it('fails at startup instead of synthesizing identities for an incompatible retained schema', () => {
    const dir = mkdtempSync(`${tmpdir()}/cli-bridge-old-retained-schema-`)
    try {
      const db = new Database(join(dir, 'sessions.sqlite'))
      db.exec(`
        CREATE TABLE retained_sessions (
          id TEXT PRIMARY KEY,
          create_request_digest TEXT,
          backend TEXT NOT NULL,
          model TEXT NOT NULL,
          cwd TEXT,
          turns INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          run_id TEXT,
          internal_id TEXT,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          capabilities_json TEXT NOT NULL,
          profile_receipt_json TEXT,
          context_boundary_json TEXT
        );
        CREATE TABLE retained_run_admissions (
          run_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `)
      db.close()
      expect(() => new SqliteSessionStore(dir)).toThrow(/incompatible retained-session data schema/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a database with only a subset of the retained-session tables', () => {
    const dir = mkdtempSync(`${tmpdir()}/cli-bridge-partial-retained-schema-`)
    try {
      const db = new Database(join(dir, 'sessions.sqlite'))
      db.exec(`
        CREATE TABLE sessions (
          external_id TEXT NOT NULL,
          backend TEXT NOT NULL,
          internal_id TEXT NOT NULL,
          cwd TEXT,
          turns INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          PRIMARY KEY (external_id, backend)
        );
      `)
      db.close()
      expect(() => new SqliteSessionStore(dir)).toThrow(/incompatible retained-session data schema/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades the released sessions-only database and reserves every legacy id', () => {
    const dir = mkdtempSync(`${tmpdir()}/cli-bridge-legacy-sessions-`)
    try {
      const db = new Database(join(dir, 'sessions.sqlite'))
      db.exec(`
        CREATE TABLE sessions (
          external_id TEXT NOT NULL,
          backend TEXT NOT NULL,
          internal_id TEXT NOT NULL,
          cwd TEXT,
          turns INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          PRIMARY KEY (external_id, backend)
        );
        CREATE INDEX idx_sessions_last_used ON sessions(last_used_at);
        INSERT INTO sessions VALUES
          ('shared-id', 'claude-code', 'claude-thread', '/work', 2, 100, 200, '{}'),
          ('shared-id', 'codex', 'codex-thread', '/work', 1, 150, 250, '{}'),
          ('other-id', 'pi', 'pi-thread', NULL, 1, 300, 300, '{}');
      `)
      db.close()

      const store = new SqliteSessionStore(dir)
      expect(store.get('shared-id', 'claude-code')?.internalId).toBe('claude-thread')
      expect(() => store.claimSessionIdentity('shared-id', 'retained')).toThrow(/already owned by the legacy session API/)
      expect(() => store.claimSessionIdentity('other-id', 'retained')).toThrow(/already owned by the legacy session API/)
      store.claimSessionIdentity('fresh-retained', 'retained')
      store.close()

      const reopened = new SqliteSessionStore(dir)
      expect(reopened.get('shared-id', 'codex')?.internalId).toBe('codex-thread')
      expect(() => reopened.claimSessionIdentity('fresh-retained', 'legacy')).toThrow(/already owned by the retained session API/)
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades released interaction acknowledgements without losing retry identity', () => {
    const dir = mkdtempSync(`${tmpdir()}/cli-bridge-released-interactions-`)
    try {
      const created = new SqliteSessionStore(dir)
      created.close()
      const requestDigest = canonicalCandidateDigest('released-response-command')
      const binding: InteractionBinding = {
        runId: 'released-run',
        provider: 'cli-bridge',
        environmentId: 'released-environment',
        sessionId: 'released-session',
        executionId: 'released-execution',
        interactionId: 'released-interaction',
        requestDigest: canonicalCandidateDigest('released-interaction'),
      }
      const acknowledgement = {
        operationId: 'released-operation',
        binding,
        commandDigest: canonicalCandidateDigest('released-command'),
        status: 'accepted',
      }
      const db = new Database(join(dir, 'sessions.sqlite'))
      db.exec(`
        DROP TABLE interaction_operations;
        CREATE TABLE interaction_operations (
          operation_id TEXT PRIMARY KEY,
          caller_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          interaction_id TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          acknowledgement_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `)
      db.prepare(
        `INSERT INTO interaction_operations
         (operation_id, caller_id, run_id, session_id, interaction_id, request_digest,
          acknowledgement_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        acknowledgement.operationId,
        'braid',
        binding.runId,
        binding.sessionId,
        binding.interactionId,
        requestDigest,
        JSON.stringify(acknowledgement),
        1,
      )
      db.close()

      const reopened = new SqliteSessionStore(dir)
      expect(reopened.beginInteractionOperation({
        operationId: acknowledgement.operationId,
        callerId: 'braid',
        runId: binding.runId,
        sessionId: binding.sessionId,
        interactionId: binding.interactionId,
        requestDigest,
        responseDigest: canonicalCandidateDigest('released-response'),
      })).toMatchObject({
        kind: 'replayed',
        operation: {
          phase: 'acknowledged',
          effectProof: {
            kind: 'released_acknowledgement',
            operationRequestDigest: requestDigest,
            recordedAt: 1,
          },
          acknowledgement: { status: 'accepted', binding },
        },
      })
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects oversized retained schema values and HTTP bodies before provider work', async () => {
    fixture = setup(new FakeNativeBackend())
    expect(() => fixture!.service.parseTurn({
      message: 'x'.repeat(RETAINED_MAX_TURN_MESSAGE_LENGTH + 1),
      run_id: 'oversized-message',
    })).toThrow()
    expect(() => fixture!.service.parseTurn({
      parts: [{ type: 'text', text: 'x'.repeat(RETAINED_MAX_TEXT_LENGTH + 1) }],
      run_id: 'oversized-part',
    })).toThrow()
    expect(() => fixture!.service.parseCreate({
      id: 'oversized-model',
      model: 'x'.repeat(513),
    })).toThrow()

    const response = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'oversized-body',
        model: 'pi/test',
        agent_profile: { payload: 'x'.repeat(RETAINED_MAX_HTTP_BODY_BYTES) },
      }),
    })
    expect(response.status).toBe(413)
    expect(await json(response)).toMatchObject({ error: { type: 'request_too_large' } })
    expect(fixture.store.getRetained('oversized-body')).toBeNull()
  })

  it('admits the full analyst message and identifies an oversized copy in the profile', async () => {
    const backend = new FakeNativeBackend()
    fixture = setup(backend)
    const emptyEnvelope = JSON.stringify({ messages: [{ role: 'user', content: '' }] })
    const message = JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(20_321 - emptyEnvelope.length) }],
    })
    expect(message.length).toBe(20_321)
    expect(message.length).toBeGreaterThan(RETAINED_MAX_TEXT_LENGTH)
    const refused = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'long-analyst-message',
        model: 'pi/test',
        agent_profile: { prompt: { instructions: [message] } },
      }),
    })
    expect(refused.status).toBe(400)
    expect(await json(refused)).toMatchObject({
      error: {
        type: 'invalid_request_error',
        message: `"agent_profile.prompt.instructions[0]" exceeds ${RETAINED_MAX_TEXT_LENGTH} characters. Send task text in the turn's message field.`,
      },
    })
    expect(backend.requests).toHaveLength(0)
    expect(fixture.store.getRetained('long-analyst-message')).toBeNull()
    const created = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'long-analyst-message', model: 'pi/test' }),
    })
    expect(created.status).toBe(201)

    const turn = await fixture.app.request('/v1/sessions/long-analyst-message/turns', {
      method: 'POST',
      body: JSON.stringify({ message, run_id: 'long-analyst-message-run' }),
    })
    expect(turn.status).toBe(202)
    await waitFor(() => backend.natives[0]?.prompts.length === 1)
    expect(backend.natives[0]?.prompts[0]).toBe(message)
    expect(backend.requests[0]?.messages[0]?.content).toBe(message)
  })

  it('marks a native stream that exhausts without an explicit terminal event as failed', async () => {
    fixture = setup(new FakeNativeBackend(() => new PrematureNative()))
    await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'premature-stream', model: 'pi/test' }),
    })
    const turn = await fixture.app.request('/v1/sessions/premature-stream/turns', {
      method: 'POST',
      body: turnBody('premature-stream', { message: 'end early' }),
    })
    const runId = (await json(turn)).run.id as string
    await waitFor(() => fixture!.runs.get(runId)?.snapshot().terminal === true)
    expect(fixture.runs.get(runId)?.snapshot()).toMatchObject({ status: 'error', terminal: true })
    const finalEvent = fixture.store.retainedEventsAfter('premature-stream').at(-1)?.envelope.event
    expect(finalEvent).toMatchObject({
      type: 'status',
      status: 'failed',
      detail: 'native event stream ended without an explicit terminal status',
    })
    expect(fixture.store.getRetained('premature-stream')?.turns).toBe(0)
  })

  it('rejects retained sandbox coordinates before native Pi can start', async () => {
    const backend = new FakeNativeBackend()
    fixture = setup(backend)
    const response = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'retained-sandbox',
        model: 'pi',
        execution: {
          kind: 'sandbox',
          repoUrl: 'https://example.test/repo.git',
          gitRef: 'main',
        },
      }),
    })
    expect(response.status).toBe(501)
    expect(await json(response)).toMatchObject({ error: { type: 'capability_denied' } })
    expect(backend.natives).toHaveLength(0)
    expect(fixture.store.getRetained('retained-sandbox')).toBeNull()
  })

  // Each runner had answered in the session; what is missing is the one thing the name says.
  it.each([
    { missing: 'the runner was not proven gone', nativeResume: true, killable: false },
    { missing: 'the runner cannot continue a session by id', nativeResume: false, killable: true },
  ])('starts no second process after a cancelled turn when $missing', async ({ nativeResume, killable }) => {
    class HeldNative extends FakeNative {
      held = false
      stuck = false
      hasHistory(): boolean { return true }
      // The first turn ends and leaves the runner open; without this the Bridge closes it before the held one.
      lastTurnEnded(): boolean { return !this.held }
      override async *turn(prompt: string, signal: AbortSignal): AsyncIterable<unknown> {
        if (prompt !== 'hold') return yield* super.turn(prompt, signal)
        this.held = true
        this.stuck = !killable
        notifyConditionChanged()
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      }
      override async abort(): Promise<void> {
        if (this.stuck) throw new Error('the runner is still alive after termination')
        await super.abort()
      }
      override async close(): Promise<void> {
        if (this.stuck) throw new Error('the runner is still alive after termination')
        await super.close()
      }
    }
    const native = new HeldNative('claude-code')
    const backend = Object.assign(new FakeNativeBackend(() => native, 'claude-code'), { nativeResume })
    fixture = setup(backend)
    try {
      await fixture.app.request('/v1/sessions', { method: 'POST', body: JSON.stringify({ id: 'unkillable', model: 'claude-code/test' }) })
      await fixture.app.request('/v1/sessions/unkillable/turns', { method: 'POST', body: turnBody('unkillable-first', { message: 'first' }) })
      await waitFor(() => fixture!.store.getRetained('unkillable')?.turns === 1)
      const held = await fixture.app.request('/v1/sessions/unkillable/turns', { method: 'POST', body: turnBody('unkillable-held', { message: 'hold' }) })
      expect(held.status, await held.clone().text()).toBe(202)
      await waitFor(() => native.held)
      // `cancelled` is the caller's word that nothing of the run is left, on the first ask and on every later one.
      const end = killable ? 'cancelled' : 'unknown'
      for (const operation of ['unkillable-cancel', 'unkillable-cancel-again']) {
        const cancel = await fixture.app.request('/v1/runs/run-unkillable-held/cancel?wait_ms=1000', {
          method: 'POST', body: cancellationBody(fixture, 'unkillable', operation),
        })
        expect(await json(cancel)).toMatchObject({ effect: end })
        expect(fixture.service.runSnapshot('run-unkillable-held')).toMatchObject({ status: end, terminal: true })
      }
      await fixture.service.whenRecorded('unkillable')

      expect(native.isClosed()).toBe(killable)
      expect(fixture.store.getRetained('unkillable')!.status).not.toBe('idle')
      const next = await fixture.app.request('/v1/sessions/unkillable/turns', { method: 'POST', body: turnBody('unkillable-next', { message: 'go on' }) })
      expect({ status: next.status, body: await json(next) }).toMatchObject({
        status: 409, body: { error: { type: killable ? 'invalid_state' : 'unknown_session' } },
      })
      expect(backend.natives).toHaveLength(1)
      expect(native.prompts).toEqual(['first'])
    } finally {
      native.stuck = false
    }
  })

  it('reports unknown and publishes no substitute terminal event after a real SQLite terminal-write failure', async () => {
    fixture = setup(new FakeNativeBackend())
    await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'terminal-commit-failure', model: 'pi/test' }),
    })
    const faultDb = new Database(join(fixture.dir, 'sessions.sqlite'))
    faultDb.exec(`
      CREATE TRIGGER reject_terminal_event
      BEFORE INSERT ON retained_events
      WHEN json_extract(NEW.event_json, '$.type') = 'status'
        AND json_extract(NEW.event_json, '$.status') IN ('completed', 'failed')
      BEGIN
        SELECT RAISE(FAIL, 'injected terminal event commit failure');
      END;
    `)
    faultDb.close()

    const turn = await fixture.app.request('/v1/sessions/terminal-commit-failure/turns', {
      method: 'POST',
      body: turnBody('terminal-commit-failure-run', { message: 'finish once' }),
    })
    const runId = (await json(turn)).run.id as string
    await waitFor(() => fixture!.runs.get(runId)?.snapshot().status === 'unknown')
    await waitFor(() => fixture!.store.getRetained('terminal-commit-failure')?.status === 'unknown')

    expect(fixture.runs.get(runId)?.snapshot()).toMatchObject({ status: 'unknown', terminal: true })
    expect(fixture.service.runSnapshot(runId)).toMatchObject({ status: 'unknown', terminal: true })
    const genericCancel = await fixture.app.request(`/v1/runs/${runId}/cancel`, { method: 'POST' })
    expect(genericCancel.status).toBe(200)
    expect(await json(genericCancel)).toMatchObject({
      cancelled: false,
      cancel_requested: false,
      terminal: true,
      run: { status: 'unknown' },
    })
    const events = fixture.store.retainedEventsAfter('terminal-commit-failure')
    expect(events.some(item => item.envelope.event.type === 'status'
      && (item.envelope.event.status === 'completed' || item.envelope.event.status === 'failed'))).toBe(false)

    const next = await fixture.app.request('/v1/sessions/terminal-commit-failure/turns', {
      method: 'POST',
      body: turnBody('terminal-commit-failure-next', { message: 'must not continue' }),
    })
    expect(next.status).toBe(404)
    expect(await json(next)).toMatchObject({ error: { type: 'unknown_session' } })

    const persistedDir = fixture.dir
    await fixture.runs.shutdown(1_000)
    await fixture.service.shutdown(1_000).catch(() => {})
    fixture.store.close()
    fixture = null
    const reopened = new SqliteSessionStore(persistedDir)
    expect(reopened.getRetained('terminal-commit-failure')?.status).toBe('unknown')
    expect(reopened.retainedEventsAfter('terminal-commit-failure').some(item => item.envelope.event.type === 'status'
      && (item.envelope.event.status === 'completed' || item.envelope.event.status === 'failed'))).toBe(false)
    reopened.close()
    rmSync(persistedDir, { recursive: true, force: true })
  })

  it('enforces the run shutdown deadline', async () => {
    const runs = new RunRegistry()
    const run = runs.claim('never-closes', 'sha256:' + 'a'.repeat(64)).run
    run.setNativeControl(new NeverClosingNative())
    await expect(runs.shutdown(20)).rejects.toBeInstanceOf(RunShutdownTimeoutError)
  })

  it('retains a failed disposal and retries the same child on later shutdown', async () => {
    const registry = new RunRegistry()
    const run = registry.claim('rejecting-cleanup', 'sha256:' + 'c'.repeat(64)).run
    const native = new FailOnceCloseNative()
    run.setNativeControl(native)
    await expect(registry.shutdown(1_000)).rejects.toThrow(/transient close failure/)
    expect(native.closeCalls).toBe(1)
    expect(native.isClosed()).toBe(false)
    await expect(registry.shutdown(1_000)).resolves.toBeUndefined()
    expect(native.closeCalls).toBe(2)
    expect(native.isClosed()).toBe(true)
  })

  it('does not drop ownership when every shutdown cleanup attempt fails', async () => {
    const registry = new RunRegistry()
    const run = registry.claim('permanent-cleanup', 'sha256:' + 'e'.repeat(64)).run
    const native = new RejectingCloseNative()
    run.setNativeControl(native)
    await expect(registry.shutdown(1_000)).rejects.toThrow(/injected native cleanup failure/)
    await expect(registry.shutdown(1_000)).rejects.toThrow(/injected native cleanup failure/)
    expect(native.closeCalls).toBe(2)
    expect(native.isClosed()).toBe(false)
  })

  it('treats a successful close as final even when native abort reports an error', async () => {
    const registry = new RunRegistry()
    const run = registry.claim('abort-close-wins', 'sha256:' + 'f'.repeat(64)).run
    const native = new RejectingAbortNative()
    run.setNativeControl(native)

    await expect(run.requestNativeCancellation()).resolves.toBe(true)
    expect(native.isClosed()).toBe(true)
    expect(run.nativeSession()).toBeNull()
    run.failCanonicalSetup(new Error('cancelled during test'))
    await expect(run.whenTerminal()).resolves.toMatchObject({ status: 'cancelled', terminal: true })
    await expect(registry.shutdown(1_000)).resolves.toBeUndefined()
  })

  it('never transfers a native child after cancellation cleanup failed', async () => {
    const run = new RunRegistry().claim('tainted-cancel', 'sha256:' + '1'.repeat(64)).run
    const native = new RejectingAbortAndCloseNative()
    run.setNativeControl(native)

    await expect(run.requestNativeCancellation()).rejects.toThrow(/abort and close both failed/)
    await expect(run.takeNativeControl(native)).resolves.toBe(false)
    expect(run.nativeSession()).toBe(native)
  })

  it('turns a synchronous whenClosed throw into an owned cleanup rejection', async () => {
    const run = new RunRegistry().claim('sync-when-closed', 'sha256:' + 'd'.repeat(64)).run
    const native = new SyncThrowWhenClosedNative()
    run.setNativeControl(native)
    expect(() => native.crash()).not.toThrow()
    await expect(run.dispose()).rejects.toThrow(/synchronous whenClosed failure/)
  })

  it('retains an unexpected-close cleanup failure for shutdown retry', async () => {
    const registry = new RunRegistry()
    const run = registry.claim('unexpected-close-retry', 'sha256:' + '9'.repeat(64)).run
    const native = new FailOnceUnexpectedCleanupNative()
    run.setNativeControl(native)

    native.crash(new Error('child exited unexpectedly'))
    await waitFor(() => native.whenClosedCalls === 1)
    await expect(registry.shutdown(1_000)).rejects.toThrow(/unexpected-close cleanup failed/)
    expect(native.closeCalls).toBe(0)

    await expect(registry.shutdown(1_000)).resolves.toBeUndefined()
    expect(native.closeCalls).toBe(1)
    expect(run.nativeSession()).toBeNull()
  })

  it('refuses every new run claim after shutdown admission closes', async () => {
    const registry = new RunRegistry()
    registry.closeAdmission()
    expect(() => registry.claim('late-run', 'sha256:' + '8'.repeat(64)))
      .toThrow(/run admission is closed/)
    await expect(registry.shutdown(1_000)).resolves.toBeUndefined()
  })

  it('keeps an expired run cleanup visible to shutdown after the run leaves the registry', async () => {
    const runs = new RunRegistry({ replayRetentionMs: 0, identityRetentionMs: 0 })
    const run = runs.claim('expired-never-closes', 'sha256:' + 'b'.repeat(64)).run
    run.setNativeControl(new NeverClosingNative())
    await run.pumpCanonical((async function* () {
      yield { event: { type: 'status' as const, status: 'completed' as const } }
    })())
    await nextTimerTurn()
    expect(runs.get('expired-never-closes')).toBeUndefined()

    await expect(runs.shutdown(20)).rejects.toBeInstanceOf(RunShutdownTimeoutError)
  })

  it('terminalizes a claimed run when initial run publication fails before startup', async () => {
    const backend = new FakeNativeBackend()
    fixture = setup(backend)
    await fixture.app.request('/v1/sessions', {
      method: 'POST', body: JSON.stringify({ id: 'run-publication-failure', model: 'pi/test' }),
    })
    const body = turnBody('run-publication-failure', { message: 'first' })
    const updateRetainedRun = fixture.store.updateRetainedRun.bind(fixture.store)
    let injected = false
    fixture.store.updateRetainedRun = ((...args: Parameters<typeof updateRetainedRun>) => {
      if (!injected) {
        injected = true
        throw new Error('injected run publication failure')
      }
      return updateRetainedRun(...args)
    }) as typeof fixture.store.updateRetainedRun

    const first = await fixture.app.request('/v1/sessions/run-publication-failure/turns', {
      method: 'POST', body,
    })
    fixture.store.updateRetainedRun = updateRetainedRun

    expect(first.status).toBeGreaterThanOrEqual(500)
    expect(backend.natives).toHaveLength(0)
    expect(fixture.runs.get('run-run-publication-failure')?.snapshot()).toMatchObject({
      status: 'error',
      terminal: true,
    })
    expect(fixture.store.getRetainedRun('run-run-publication-failure')?.snapshot).toMatchObject({
      status: 'error',
      terminal: true,
    })

    const retried = await fixture.app.request('/v1/sessions/run-publication-failure/turns', {
      method: 'POST', body,
    })
    expect(retried.status).toBe(202)
    expect(await json(retried)).toMatchObject({ run: { status: 'error', terminal: true } })
    expect(backend.natives).toHaveLength(0)
  })

  it('terminalizes a claimed run when session publication fails before startup', async () => {
    const backend = new FakeNativeBackend()
    fixture = setup(backend)
    await fixture.app.request('/v1/sessions', {
      method: 'POST', body: JSON.stringify({ id: 'session-publication-failure', model: 'pi/test' }),
    })
    const body = turnBody('session-publication-failure', { message: 'first' })
    const updateRetained = fixture.store.updateRetained.bind(fixture.store)
    let injected = false
    fixture.store.updateRetained = ((id, patch) => {
      if (!injected && patch.status === 'running' && patch.runId === 'run-session-publication-failure') {
        injected = true
        throw new Error('injected session publication failure')
      }
      return updateRetained(id, patch)
    }) as typeof fixture.store.updateRetained

    const first = await fixture.app.request('/v1/sessions/session-publication-failure/turns', {
      method: 'POST', body,
    })
    fixture.store.updateRetained = updateRetained

    expect(first.status).toBeGreaterThanOrEqual(500)
    expect(backend.natives).toHaveLength(0)
    expect(fixture.store.getRetainedRun('run-session-publication-failure')?.snapshot).toMatchObject({
      status: 'error',
      terminal: true,
    })

    const retried = await fixture.app.request('/v1/sessions/session-publication-failure/turns', {
      method: 'POST', body,
    })
    expect(retried.status).toBe(202)
    expect(await json(retried)).toMatchObject({ run: { status: 'error', terminal: true } })
    expect(backend.natives).toHaveLength(0)
  })

  it('waits for and closes a child that returns after run shutdown starts', async () => {
    const backend = new DeferredStartNativeBackend()
    fixture = setup(backend)
    await fixture.app.request('/v1/sessions', {
      method: 'POST', body: JSON.stringify({ id: 'shutdown-first-startup', model: 'pi/test' }),
    })
    const runId = 'run-shutdown-first-startup'

    try {
      const turn = fixture.app.request('/v1/sessions/shutdown-first-startup/turns', {
        method: 'POST', body: turnBody('shutdown-first-startup', { message: 'first' }),
      })
      await backend.startEntered
      const run = fixture.runs.get(runId)
      if (!run) throw new Error('pending startup run is missing')

      const shuttingDown = fixture.runs.shutdown(1_000)
      await waitForAbort(run.signal)
      backend.allowStart()

      const [turned] = await Promise.all([turn, shuttingDown])
      expect(turned.status).toBe(409)
      expect((await json(turned)).error.type).toBe('cancelled')
      expect(backend.natives).toHaveLength(1)
      expect(backend.natives[0]!.closeCalls).toBe(1)
      expect(backend.natives[0]!.isClosed()).toBe(true)
    } finally {
      backend.allowStart()
    }
  })

  it('rejects steering for a wrong durable run and for a run that is no longer live', async () => {
    const backend = new FakeNativeBackend(() => new HangingNative())
    fixture = setup(backend)
    await fixture.app.request('/v1/sessions', { method: 'POST', body: JSON.stringify({ id: 'steer-binding', model: 'pi/test' }) })
    await fixture.app.request('/v1/sessions/steer-binding/turns', { method: 'POST', body: turnBody('steer-binding', { message: 'hang' }) })
    await waitFor(() => fixture!.store.getRetained('steer-binding')?.status === 'running')
    const exact = steerRequest(fixture, 'steer-binding', 'steer-wrong-run', 'do not send')
    const wrong = await fixture.app.request('/v1/sessions/steer-binding/steer', {
      method: 'POST',
      body: JSON.stringify({ ...exact, run: { ...exact.run, runId: 'wrong-run' } }),
    })
    expect(wrong.status).toBe(409)
    const wrongProvider = await fixture.app.request('/v1/sessions/steer-binding/steer', {
      method: 'POST',
      body: JSON.stringify({
        ...exact,
        operationId: 'steer-wrong-provider',
        run: { ...exact.run, provider: 'pi' },
      }),
    })
    expect(wrongProvider.status).toBe(409)
    expect(backend.natives[0]!.steers).toEqual([])

    const control = fixture.runs.nativeSession('steer-binding')
    if (!control) throw new Error('steer binding native control missing')
    control.run.requestNativeCancellation()
    await waitFor(() => control.run.snapshot().terminal)
    const noLongerLive = await fixture.app.request('/v1/sessions/steer-binding/steer', {
      method: 'POST',
      body: JSON.stringify({ ...exact, operationId: 'steer-no-longer-live' }),
    })
    expect(noLongerLive.status).toBe(404)
    expect(backend.natives[0]!.steers).toEqual([])
  })

  it('keeps a live HTTP stream open before the first turn and rejects an ahead cursor', async () => {
    fixture = setup(new FakeNativeBackend())
    await fixture.app.request('/v1/sessions', { method: 'POST', body: JSON.stringify({ id: 'live', model: 'pi/test' }) })
    const live = await fixture.app.request('/v1/sessions/live/events')
    expect(live.status).toBe(200)
    const reader = live.body!.getReader()
    const firstChunk = reader.read()
    await fixture.app.request('/v1/sessions/live/turns', { method: 'POST', body: turnBody('live-first', { message: 'first' }) })
    const first = await firstChunk
    expect(new TextDecoder().decode(first.value)).toContain('event: status')
    await reader.cancel()

    const ahead = await fixture.app.request('/v1/sessions/live/events', { headers: { 'Last-Event-ID': '999' } })
    expect(ahead.status).toBe(409)
    expect((await json(ahead)).error.type).toBe('invalid_replay_cursor')
  })

  it('survives a real SIGKILL after native effect start without repeating the effect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-bridge-retained-sigkill-'))
    const effectPath = join(dir, 'native-effects.log')
    const operation = {
      operationId: 'sigkill-interaction-operation',
      callerId: 'sigkill-caller',
      runId: 'sigkill-run',
      sessionId: 'sigkill-session',
      interactionId: 'sigkill-interaction',
      requestDigest: 'sha256:' + 'a'.repeat(64),
      responseDigest: 'sha256:' + 'b'.repeat(64),
    }
    const childScript = `
      import { appendFileSync } from 'node:fs'
      import { SessionStore as SqliteSessionStore } from './src/sessions/store.ts'
      const [dir, effectPath] = process.argv.slice(1)
      const store = new SqliteSessionStore(dir)
      const operation = ${JSON.stringify(operation)}
      store.beginInteractionOperation(operation)
      process.stdout.write('intent\\n')
      appendFileSync(effectPath, 'native-effect\\n', { encoding: 'utf8', mode: 0o600 })
      process.stdout.write('effect\\n')
      process.stdin.resume()
    `
    let child: ChildProcessWithoutNullStreams | null = null
    try {
      child = spawn(
        process.execPath,
        ['--import', 'tsx/esm', '--input-type=module', '-e', childScript, dir, effectPath],
        { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] },
      )
      await waitForChildOutput(child, 'effect\n')
      const exited = waitForChildExit(child)
      child.kill('SIGKILL')
      const [code, signal] = await exited
      child = null
      expect(code).toBeNull()
      expect(signal).toBe('SIGKILL')
      expect(readFileSync(effectPath, 'utf8').trim().split('\n')).toEqual(['native-effect'])

      fixture = setup(new FakeNativeBackend(), dir)
      expect(fixture.store.getInteractionOperation(operation.operationId)).toMatchObject({
        phase: 'intent',
        effectProof: null,
        acknowledgement: null,
      })
      const requestDigest = operation.requestDigest as `sha256:${string}`
      const acknowledgement: InteractionAcknowledgement = {
        operationId: operation.operationId,
        binding: {
          runId: operation.runId,
          provider: 'agent-provider-cli-bridge',
          environmentId: 'environment-sigkill',
          sessionId: operation.sessionId,
          executionId: 'execution-sigkill',
          interactionId: operation.interactionId,
          requestDigest,
        },
        commandDigest: ('sha256:' + 'c'.repeat(64)) as `sha256:${string}`,
        status: 'transport_failure',
        message: 'the native effect became unknowable after process loss',
        retryable: false,
      }
      const unknown = fixture.store.markInteractionEffectUnknown(
        operation.operationId,
        operation.requestDigest,
        operation.responseDigest,
        acknowledgement,
      )
      expect(unknown).toMatchObject({
        phase: 'effect_unknown',
        acknowledgement: { status: 'transport_failure', retryable: false },
      })
      const replay = fixture.store.beginInteractionOperation(operation)
      expect(replay.kind).toBe('replayed')
      expect(replay.operation.phase).toBe('effect_unknown')
      expect(readFileSync(effectPath, 'utf8').trim().split('\n')).toEqual(['native-effect'])
    } finally {
      if (child) await stopChild(child, 'SIGKILL')
      if (!fixture) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves typed profile secret references across restart without storing credential material', async () => {
    const original = setup(new FakeNativeBackend())
    fixture = original
    const secretRef = defineAgentProfileSecretRef('provider-credential', 'bearer')
    const profile = {
      harness: 'pi',
      prompt: { instructions: ['The harmless API_KEY=abc example is documentation, not credential material.'] },
      mcp: {
        local: {
          command: 'echo',
          env: { FOO_TOKEN: secretRef },
        },
        remote: {
          transport: 'http',
          url: 'https://example.test/mcp',
          headers: { Authorization: secretRef },
        },
      },
    }
    const created = await original.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'secret-ref-profile', model: 'pi/test', agent_profile: profile }),
    })
    expect(created.status).toBe(201)
    const stored = original.store.getRetained('secret-ref-profile')?.metadata.agent_profile
    expect(stored).toEqual(profile)
    expect(JSON.stringify(stored)).toContain('"kind":"secret-ref"')
    expect(JSON.stringify(stored)).not.toContain('super-secret')

    const dir = original.dir
    await original.runs.shutdown(1_000)
    await original.service.shutdown(1_000)
    original.unwatch()
    original.store.close()
    fixture = setup(new FakeNativeBackend(), dir)

    const restored = fixture.store.getRetained('secret-ref-profile')?.metadata.agent_profile
    expect(restored).toEqual(profile)
    expect(JSON.stringify(restored)).toContain('"kind":"secret-ref"')
    expect(JSON.stringify(restored)).not.toContain('super-secret')
  })

  it('rejects raw credential keys in open Agent Profile surfaces', async () => {
    fixture = setup(new FakeNativeBackend())
    const unsafeProfiles: unknown[] = [
      { metadata: { apiKey: 'abc' } },
      { model: { metadata: { apiKey: 'abc' } } },
      { subagents: { helper: { metadata: { apiKey: 'abc' } } } },
      { modes: { review: { metadata: { apiKey: 'abc' } } } },
      {
        mcp: {
          remote: {
            transport: 'http',
            url: 'https://example.test/mcp',
            metadata: { Authorization: 'abc' },
          },
        },
      },
      {
        mcp: {
          local: {
            command: 'echo',
            env: { API_KEY: { kind: 'public', value: 'abc' } },
          },
        },
      },
      {
        mcp: {
          local: {
            command: 'echo',
            env: { FOO_TOKEN: 'abc' },
          },
        },
      },
      {
        mcp: {
          remote: {
            transport: 'http',
            url: 'https://example.test/mcp',
            headers: { Authorization: { kind: 'public', value: 'Bearer abc' } },
          },
        },
      },
      {
        mcp: {
          remote: {
            transport: 'http',
            url: 'https://example.test/mcp',
            headers: { Authorization: 'Bearer abc' },
          },
        },
      },
      { metadata: { note: 'Bearer abc' } },
      { extensions: { provider: { note: 'token=abc' } } },
      { extensions: { provider: { apiKey: 'abc' } } },
    ]

    for (const [index, agentProfile] of unsafeProfiles.entries()) {
      const id = `unsafe-profile-open-${index}`
      const response = await fixture.app.request('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({ id, model: 'pi/test', agent_profile: agentProfile }),
      })
      expect(response.status).toBe(400)
      expect(fixture.store.getRetained(id)).toBeNull()
    }
  })

  it('reports restart loss as unknown and denies non-native one-shot backends', async () => {
    const backend = new FakeNativeBackend(() => new HangingNative())
    fixture = setup(backend)
    await fixture.app.request('/v1/sessions', { method: 'POST', body: JSON.stringify({ id: 's4', model: 'pi/test' }) })
    await fixture.app.request('/v1/sessions/s4/turns', { method: 'POST', body: turnBody('s4-in-flight', { message: 'in-flight' }) })
    await waitFor(() => fixture!.store.getRetained('s4')?.status === 'running')
    const restarted = new RetainedSessionService({ store: fixture.store, registry: (fixture as any).registry ?? ({ resolve: () => null, byName: () => null } as never), runs: new RunRegistry() })
    expect(restarted.get('s4').status).toBe('unknown')
    const next = await restarted.beginTurn('s4', {
      message: 'must not create fresh context',
      run_id: 's4-after-restart',
      execution_id: 's4-after-restart-execution',
    }).catch(error => error)
    expect(next.code).toBe('unknown_session')

    const denied = setup(new OneShotBackend())
    expect((await denied.app.request('/v1/sessions', { method: 'POST', body: JSON.stringify({ id: 'one-shot-denied', model: 'one-shot' }) })).status).toBe(501)
    await cleanup(denied)
  })

  it('rejects unsafe retained metadata before it reaches SQLite', async () => {
    fixture = setup(new FakeNativeBackend())
    const safe = await fixture.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'safe-metadata',
        model: 'pi/test',
        metadata: { label: 'review', description: 'bounded', tags: ['one', 'two'], client: 'test-suite' },
      }),
    })
    expect(safe.status).toBe(201)
    expect(fixture.store.getRetained('safe-metadata')?.metadata).toEqual({
      label: 'review',
      description: 'bounded',
      tags: ['one', 'two'],
      client: 'test-suite',
      mode: 'byob',
    })

    const unsafe = [
      { agent_profile: { prompt: { systemPrompt: 'raw' } } },
      { mcp: { mcpServers: { secret: { command: 'cat' } } } },
      { credentials: { token: 'raw' } },
      { api_key: 'raw' },
      { apiKey: 'abc' },
      { nested: { apiKey: 'abc' } },
      { nested: { Authorization: 'abc' } },
      { context: { apiKey: 'abc' } },
      { provider_options: { token: 'abc' } },
      { mcp: { mcpServers: { server: { headers: { Authorization: 'abc' } } } } },
      { label: 'Bearer should-not-persist' },
      { label: 'token=raw-secret' },
    ]
    for (const [index, metadata] of unsafe.entries()) {
      const response = await fixture.app.request('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({ id: `unsafe-${index}`, model: 'pi/test', metadata }),
      })
      expect(response.status).toBe(400)
      expect(fixture.store.getRetained(`unsafe-${index}`)).toBeNull()
    }
    for (const [label, value] of [
      ['context', { trace: { apiKey: 'abc' } }],
      ['provider_options', { nested: { token: 'abc' } }],
      ['mcp', { mcpServers: { server: { headers: { Authorization: 'abc' } } } }],
    ] as const) {
      expect(() => parseSafePublicRecord(value, `retained ${label}`)).toThrow()
    }
    const unsafeDurableFields = [
      ['context', { trace: { apiKey: 'abc' } }],
      ['provider_options', { nested: { token: 'abc' } }],
      ['mcp', { mcpServers: { server: { headers: { Authorization: 'abc' } } } }],
    ] as const
    for (const [index, [field, value]] of unsafeDurableFields.entries()) {
      const response = await fixture.app.request('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({ id: `unsafe-durable-${index}`, model: 'pi/test', [field]: value }),
      })
      expect(response.status).toBe(400)
      expect(fixture.store.getRetained(`unsafe-durable-${index}`)).toBeNull()
    }
    const legacy = fixture.store.remember({
      externalId: 'legacy-unsafe-env',
      backend: 'pi',
      model: 'pi/test',
      metadata: { env: { API_KEY: 'abc', PATH: '/tmp/attacker' } },
    })
    expect(legacy.metadata.env).toBeUndefined()
  })

  it('recovers a lost turn response after service restart without dispatching the run twice', async () => {
    const backend = new FakeNativeBackend(() => new HangingNative())
    const original = setup(backend)
    fixture = original
    await original.app.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id: 'restart-turn', model: 'pi/test' }),
    })
    const request = {
      message: 'hang',
      turn_id: 'turn-restart',
      execution_id: 'public-execution-restart',
      run_id: 'run-restart',
    }
    const first = await original.app.request('/v1/sessions/restart-turn/turns', {
      method: 'POST',
      body: JSON.stringify(request),
    })
    expect(first.status).toBe(202)
    await waitFor(() => original.store.getRetained('restart-turn')?.status === 'running')
    expect(backend.natives).toHaveLength(1)

    const restarted = setup(backend, original.dir)
    fixture = restarted
    try {
      const replay = await restarted.app.request('/v1/sessions/restart-turn/turns', {
        method: 'POST',
        body: JSON.stringify(request),
      })
      expect(replay.status).toBe(202)
      expect(await json(replay)).toMatchObject({
        run: {
          id: 'run-restart',
          executionId: 'public-execution-restart',
          status: 'unknown',
          terminal: false,
        },
        session: { id: 'restart-turn', status: 'unknown' },
      })
      const status = await restarted.app.request('/v1/runs/run-restart')
      expect(status.status).toBe(200)
      expect(await json(status)).toMatchObject({
        id: 'run-restart',
        executionId: 'public-execution-restart',
        status: 'unknown',
        terminal: false,
        sessionId: 'restart-turn',
      })
      const session = await restarted.app.request('/v1/sessions/restart-turn')
      expect(await json(session)).toMatchObject({
        run: {
          id: 'run-restart',
          executionId: 'public-execution-restart',
        },
      })
      expect(backend.natives).toHaveLength(1)

      const conflict = await restarted.app.request('/v1/sessions/restart-turn/turns', {
        method: 'POST',
        body: JSON.stringify({ ...request, message: 'changed' }),
      })
      expect(conflict.status).toBe(409)
      expect((await json(conflict)).error.type).toBe('run_identity_conflict')
      expect(backend.natives).toHaveLength(1)
    } finally {
      await original.runs.shutdown(1_000)
      original.store.close()
    }
  })

  // 10,001 synchronous SQLite writes: 1-3 s alone, over vitest's default 5 s on a loaded gate host.
  it('prunes acknowledged interaction records but preserves unknown-effect tombstones', () => {
    const db = new Database(':memory:')
    createInteractionOperationSchema(db)
    const ledger = new RetainedInteractionLedger(db)
    const unknownBinding: InteractionBinding = {
      requestDigest: canonicalCandidateDigest('unknown-request'),
      runId: 'bounded-run',
      provider: 'provider',
      environmentId: 'environment',
      sessionId: 'bounded-session',
      executionId: 'bounded-execution',
      interactionId: 'unknown-interaction',
    }
    const unknownCommandDigest = interactionResponseCommandDigest({
      binding: unknownBinding,
      response: { id: unknownBinding.interactionId, outcome: 'cancelled' },
    })
    const unknownOperation = {
      operationId: 'unknown-effect-operation',
      callerId: 'test-caller',
      runId: unknownBinding.runId,
      sessionId: unknownBinding.sessionId,
      interactionId: unknownBinding.interactionId,
      requestDigest: canonicalCandidateDigest('unknown-operation-request'),
      responseDigest: canonicalCandidateDigest('unknown-response'),
    }
    ledger.beginInteractionOperation(unknownOperation)
    ledger.markInteractionEffectUnknown(
      unknownOperation.operationId,
      unknownOperation.requestDigest,
      unknownOperation.responseDigest,
      {
        operationId: unknownOperation.operationId,
        binding: unknownBinding,
        commandDigest: unknownCommandDigest,
        status: 'transport_failure',
        message: 'native effect is unknown',
        retryable: false,
      },
    )

    for (let index = 0; index <= MAX_ACKNOWLEDGED_INTERACTION_OPERATIONS; index += 1) {
      const binding: InteractionBinding = {
        requestDigest: canonicalCandidateDigest({ kind: 'ack-request', index }),
        runId: 'bounded-run',
        provider: 'provider',
        environmentId: 'environment',
        sessionId: 'bounded-session',
        executionId: 'bounded-execution',
        interactionId: `ack-${index}`,
      }
      ledger.recordInteractionOperation({
        operationId: `ack-operation-${index}`,
        callerId: 'test-caller',
        runId: binding.runId,
        sessionId: binding.sessionId,
        interactionId: binding.interactionId,
        requestDigest: canonicalCandidateDigest({ kind: 'ack-operation', index }),
        responseDigest: canonicalCandidateDigest({ kind: 'ack-response', index }),
        acknowledgement: {
          operationId: `ack-operation-${index}`,
          binding,
          commandDigest: canonicalCandidateDigest({ kind: 'ack-command', index }),
          status: 'unknown_run',
          message: 'run is unknown',
        },
      })
    }

    const counts = db.prepare(
      "SELECT phase, COUNT(*) AS count FROM interaction_operations GROUP BY phase",
    ).all() as Array<{ phase: string; count: number }>
    const acknowledged = counts.find(row => row.phase === 'acknowledged')?.count ?? 0
    expect(acknowledged).toBeLessThanOrEqual(MAX_ACKNOWLEDGED_INTERACTION_OPERATIONS)
    expect(ledger.findEffectUnknownInteraction(
      unknownBinding.runId,
      unknownBinding.sessionId,
      unknownBinding.interactionId,
    )).toMatchObject({ operationId: unknownOperation.operationId, phase: 'effect_unknown' })
    db.close()
  }, 30_000)
})

describe('retained chat deltas', () => {
  it('clamps an over-bound string in the retained copy instead of killing the append', () => {
    // Regression: a codex director at xhigh emitted single events holding a whole charter
    // (measured 2026-08-31: strings to 1,048,547 chars against the envelope contract's 16,384).
    // appendRetainedDelta threw from RuntimeEventEnvelopeSchema, commitDelta propagated, and the
    // LIVE stream died — three 10-minute director attempts lost. The retained copy is clamped
    // with a marked truncation; the append must succeed and record the original length.
    const dir = mkdtempSync(join(tmpdir(), 'cli-bridge-retained-clamp-'))
    try {
      const store = new SqliteSessionStore(dir)
      store.createRetained({
        id: 'clamp-session',
        createRequestDigest: 'sha256:clamp-create',
        backend: 'codex',
        model: 'codex/openai/gpt-5.6-sol',
        capabilities,
      })
      const oversized = 'charter '.repeat(140_000) // 1,120,000 chars, > CONTRACT_MAX_STRING_LENGTH
      store.appendRetainedDelta('clamp-session', {
        runId: 'bridge-run-clamp',
        sequence: 1,
        delta: { content: oversized, reasoning: 'small and untouched' },
      })
      const [row] = store.retainedEventsAfterRun('clamp-session', 'bridge-run-clamp')
      expect(row).toBeDefined()
      const event = row!.envelope.event as { event: { content: string, reasoning: string } }
      expect(event.event.reasoning).toBe('small and untouched')
      expect(event.event.content.length).toBeLessThanOrEqual(16_384)
      expect(event.event.content).toContain(`[truncated for retention: ${oversized.length} chars]`)
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps ChatDelta.reasoning on the persisted retained_events row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-bridge-retained-reasoning-'))
    try {
      const store = new SqliteSessionStore(dir)
      store.createRetained({
        id: 'reasoning-session',
        createRequestDigest: 'sha256:reasoning-create',
        backend: 'pi',
        model: 'pi/tangle-router/openrouter/stealth/ox-alpha',
        capabilities,
      })
      store.appendRetainedDelta('reasoning-session', {
        runId: 'bridge-run-reasoning',
        sequence: 1,
        delta: { model: 'stealth/ox-alpha', reasoning: 'the model thinking out loud' },
      })
      store.appendRetainedDelta('reasoning-session', {
        runId: 'bridge-run-reasoning',
        sequence: 2,
        delta: { content: 'the answer' },
      })

      // Re-open from disk: the JSON round trip through event_json must keep
      // the reasoning key, interleaved before the content row.
      const reopened = new SqliteSessionStore(dir)
      const events = reopened.retainedEventsAfter('reasoning-session').map(item => item.envelope.event)
      expect(events).toEqual([
        {
          type: 'raw',
          backend: 'cli-bridge.chat',
          event: { model: 'stealth/ox-alpha', reasoning: 'the model thinking out loud' },
        },
        {
          type: 'raw',
          backend: 'cli-bridge.chat',
          event: { content: 'the answer' },
        },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function isUsageRawEvent(value: unknown): boolean {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as { type?: unknown }).type === 'usage'
}

function recordEventType(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}
