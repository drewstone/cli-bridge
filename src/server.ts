import { DurableRunWriter } from './sessions/durable-writer.js'
import { privateCopyRedactor } from './executors/raw-capture.js'
import type { PrivateRunRedactionObserver } from './private-mcp.js'
import { captureTerminalNativeFamily } from './executors/native-capture.js'
import { createHostServiceBindings } from './host-services.js'
import { hostRequestJail } from './jail/host-request.js'
import type { NativeSessionBackend, RetainedJournalBinding } from './backends/types.js'
/**
 * cli-bridge server entry — Hono on Node.
 *
 * Wires config → session store → backend registry → routes. The bearer
 * guard runs in one place (as Hono middleware); everything downstream
 * trusts the caller is authorized if it got this far.
 */

import { join, resolve } from 'node:path'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import { serve } from '@hono/node-server'
import { signedInBackends } from './default-backends.js'
import { JAIL_BACKEND_ENV, JAIL_HOST_EGRESS_ENV, JAIL_OUTER_PROXY_ENV, anyBackendSpawnsOnHost, assertListenerConfig, loadConfig, localBackends, type Config } from './config.js'
import { assertHostConfiguration } from './config.js'
import { SessionStore } from './sessions/store.js'
import { nativeRedactionHistorySchema } from './sessions/legacy-metadata.js'
import { BackendRegistry } from './backends/registry.js'
import { createLocalBackend } from './backends/local.js'
import { ClaudishBackend } from './backends/claudish.js'
import { CodexBackend } from './backends/codex.js'
import { WireBackend, rowLaunch } from './backends/wire-backend.js'
import { acpAgentHooks, acpAgentLaunch } from './backends/acp-agents.js'
import { OneShotBackend } from './backends/one-shot.js'
import { ExoBackend } from './backends/exo.js'
import { oneShotAgents } from './backends/one-shot-agents.js'
import { PrimeBackend } from './backends/prime.js'
import { SandboxBackend } from './backends/sandbox.js'
import { createProfileCatalog, type ProfileCatalog } from './profiles/loader.js'
import { mountChatCompletions } from './routes/chat-completions.js'
import { mountHealth } from './routes/health.js'
import { bindProbeRecords } from './backends/health.js'
import { mountModels } from './routes/models.js'
import { createNativeCatalog } from './native-catalog.js'
import { mountProfiles } from './routes/profiles.js'
import { mountResponses } from './routes/responses.js'
import { mountSessions } from './routes/sessions.js'
import { mountRuns } from './routes/runs.js'
import { mountInteractive } from './routes/interactive.js'
import { continueInterruptedRuns } from './runs/continue-interrupted.js'
import { RetainedSessionService, mountRetainedSessions } from './sessions/retained.js'
import { mountCadRender } from './routes/cad-render.js'
import { mountImagesGenerate } from './routes/images-generate.js'
import { mountMetrics } from './routes/metrics.js'
import { detectLocalSeats } from './local-seats.js'
import { AdmissionGate } from './admission.js'
import { configureScopedHostExecutor } from './executors/scoped-host.js'
import { configureHostExecutor } from './executors/host.js'
import { assertExecutorLimits, executorLimitsFromEnv, localHarnesses } from './config.js'
import { RunRegistry } from './runs/registry.js'
import { TraceEmitter } from './trace/emitter.js'
import { JsonlSpanSink, nullSpanSink } from './trace/sink.js'
import { selectJailBackend } from './jail/index.js'
import {
  acquireDataDirectoryLock,
  acquireInstanceLock,
  InstanceLockError,
  type InstanceLock,
} from './runtime/single-instance.js'
import { reapStalePrivateTemporaryRoots } from './runtime/private-temporary.js'
import { bindIncomingRequest } from './http/request-source.js'
import type { BridgeServer, StartServerOptions } from './server-options.js'
import { mountHubMcp } from './hub-mcp.js'
import { resolveProfileResources } from './profile-resources.js'
import { resolveAgentProfile } from './backends/profile-support.js'
import { mountCallerTools, type CallerTools } from './caller-tools.js'
import { ChangeRecorder } from './change-ledger/recorder.js'

function parseEnvPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parseEnvNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`invalid ${name}: expected a non-negative integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`invalid ${name}: expected a non-negative integer`)
  return value
}

export interface BuildAppExtras {
  shutdownHooks: Array<() => Promise<void>>
}

/** What this Bridge implements, on its root document. */
const BRIDGE_CAPABILITIES = {
  profileMaterialization: 'cli-bridge.profile-materialization.v2',
  // Implemented receipt format only; each terminal capture proves its own availability and integrity.
  nativeCapture: 'cli-bridge.native-capture.v1',
  usageCostProvenance: 'cli-bridge.usage-cost.v1',
  // A native continuation that names the boundary a `boundary_mismatch` refusal reported as actual is admitted
  // while the live native session is there: the runner took a turn by itself outside any Bridge turn.
  nativeContinuation: 'cli-bridge.native-continuation.observed-boundary.v1',
  // Platform attachments carried outside the session-bound profile;
  // dispatchers gate on this flag and refuse loud when it is absent.
  runtimeAttachments: { mcp: true },
} as const

export async function buildApp(config: Config, cwd = process.cwd(), hubOptions?: StartServerOptions['hub'], mcpSecrets?: StartServerOptions['mcpSecrets'], onRunRedaction?: StartServerOptions['onRunRedaction'], quiet?: boolean): Promise<{
  app: Hono
  sessions: SessionStore
  registry: BackendRegistry
  runs: RunRegistry
  catalog: ProfileCatalog
  extras: BuildAppExtras
  hostServices: ReturnType<typeof createHostServiceBindings>; callerTools: CallerTools
  /** Starts the model listing's first read before a client asks for it. */
  warmModels: () => void
}> {
  // The host policy and its enforcement share an immutable startup snapshot.
  config = { ...config }
  const sessions = new SessionStore(config.dataDir)
  const extras: BuildAppExtras = { shutdownHooks: [] }
  // Successful runner probes outlive a restart inside BRIDGE_HEALTH_READY_CACHE_TTL_MS; the connection opens on first use.
  // A store that cannot answer is an empty cache, never a probe failure.
  const unbindProbeRecords = bindProbeRecords({
    read: (key, since) => { try { return sessions.probeRecords().read(key, since) } catch { return undefined } },
    write: (key, health, probedAt, retiredBefore) => { try { sessions.probeRecords().write(key, health, probedAt, retiredBefore) } catch {} },
  })
  extras.shutdownHooks.push(async () => unbindProbeRecords())
  // One entry per live run, released when its job ends; a conversation keeps only its latest protected run,
  // whose authority the next turn must match. Externally issued redactors live until server close.
  type RedactionBinding = Parameters<PrivateRunRedactionObserver>[0]
  const nativeRedactors = new Map<string, {
    binding: RedactionBinding; authority: Set<string>; redactor: ReturnType<typeof privateCopyRedactor>; ended?: true; withheld?: string
  }>()
  const latestRunOf = new Map<string, string>()
  const runOfRequest = new WeakMap<object, string>()
  const conversationOf = (binding: RedactionBinding) =>
    binding.sessionId ? JSON.stringify([binding.sessionId, binding.profileDigest, binding.cwd]) : undefined
  // Admission releases this after the job, so the run's native capture has already read its entry.
  const releaseRunRedaction = (request: object) => {
    const key = runOfRequest.get(request)
    const entry = key === undefined ? undefined : nativeRedactors.get(key)
    if (!key || !entry) return
    entry.ended = true
    const conversation = conversationOf(entry.binding)
    if (conversation !== undefined && latestRunOf.get(conversation) === key) {
      // The next turn of a protected conversation must find this exact authority.
      if (entry.authority.size > 0) return
      latestRunOf.delete(conversation)
    }
    nativeRedactors.delete(key)
  }
  // An embedded host may redact after job cleanup, so its redactors live until close: one per run, unbounded by design.
  const issuedRedactors = new Set<ReturnType<typeof privateCopyRedactor>>()
  const observedJournals = new Map<string, RetainedJournalBinding>()
  const nativeRedactionEpoch = randomUUID()
  const jailBackend = config.jailBackend ?? 'bwrap'
  const hostServices = createHostServiceBindings(Boolean(config.bearer), quiet, jailBackend)
  try {
  const registry = new BackendRegistry()
  const runs = new RunRegistry({
    replayRetentionMs: parseEnvPositiveInt('BRIDGE_RUN_REPLAY_RETENTION_MS', 60_000),
    identityRetentionMs: parseEnvPositiveInt('BRIDGE_RUN_IDENTITY_RETENTION_MS', 86_400_000),
    maxReplayDeltas: parseEnvPositiveInt('BRIDGE_RUN_MAX_REPLAY_DELTAS', 10_000),
    maxReplayBytes: parseEnvPositiveInt('BRIDGE_RUN_MAX_REPLAY_BYTES', 32 * 1024 * 1024),
    maxLifetimeMs: parseEnvNonNegativeInt('BRIDGE_RUN_MAX_LIFETIME_MS', 0),
  })
  extras.shutdownHooks.push(async () => await runs.shutdown())
  extras.shutdownHooks.push(async () => { for (const backend of registry.all()) await backend.close?.() })
  extras.shutdownHooks.push(async () => hostServices.close())
  extras.shutdownHooks.push(async () => {
    for (const { redactor, authority } of nativeRedactors.values()) { redactor.close(); authority.clear() }
    for (const redactor of issuedRedactors) redactor.close()
    nativeRedactors.clear(); latestRunOf.clear(); issuedRedactors.clear(); observedJournals.clear()
  })
  const durableWriter = config.asyncDurableWrites ? new DurableRunWriter(config.dataDir) : null
  if (durableWriter) {
    extras.shutdownHooks.push(() => durableWriter.close())
    await durableWriter.open()
  }
  const catalog = createProfileCatalog(config.sandboxProfilesDir)
  const admission = new AdmissionGate(config.admission)
  extras.shutdownHooks.push(async () => admission.close())

  const jailEnv = {
    BRIDGE_JAIL_MODE: config.jailMode,
    [JAIL_BACKEND_ENV]: jailBackend,
    [JAIL_HOST_EGRESS_ENV]: config.jailHostEgressEnforced ? '1' : '0',
    [JAIL_OUTER_PROXY_ENV]: config.jailOuterProxyEnforced ? '1' : '0',
    BRIDGE_JAIL_ROOT: config.jailRoot ?? undefined,
    BRIDGE_JAIL_RO_PATHS: config.jailReadablePaths.join(','),
    BRIDGE_JAIL_RW_PATHS: config.jailWritablePaths.join(','),
    BRIDGE_JAIL_RW_PROFILE_TAG: config.jailWritableProfileTag,
    BRIDGE_JAIL_OFFLINE_TOOLS: config.jailOfflineTools ? '1' : '0',
    BRIDGE_JAIL_FALLBACK: config.jailFallback,
    ...(config.jailNetwork ? { BRIDGE_JAIL_NETWORK: config.jailNetwork } : {}),
    ...(config.ironProxyBin ? { BRIDGE_IRON_PROXY_BIN: config.ironProxyBin } : {}),
    ...(config.proxySecretCommand ? { BRIDGE_PROXY_SECRET_COMMAND: config.proxySecretCommand } : {}),
    ...(config.jailRelayAllow?.length ? { BRIDGE_JAIL_RELAY_ALLOW: config.jailRelayAllow.join(',') } : {}),
  }
  // The public routing metadata and actual registration share one owner.
  for (const { name, harness, kind } of localBackends) {
    if (!config.backends.has(name)) continue
    if (kind === 'native') {
      // The backends whose retained session resolves its own jail.
      const retained = ['pi', 'opencode', 'kimi', 'codex', 'gemini'].includes(name)
      registry.register(createLocalBackend(config, name, { stateDir: join(config.dataDir, name), ...(retained ? { jailEnv } : {}) }))
    } else if (kind === 'acp') {
      const hooks = acpAgentHooks[name]
      registry.register(new WireBackend({ launch: acpAgentLaunch[name], ...(hooks ? { hooks } : {}), name: harness, alias: name,
        bin: config[`${name}Bin`], timeoutMs: config.cliTimeoutMsDefault, jailEnv }))
    } else if (kind === 'one-shot') {
      registry.register(new OneShotBackend({ name: harness, alias: name, bin: config[`${name}Bin`], agent: oneShotAgents[name],
        timeoutMs: config.cliTimeoutMsDefault }))
    } else if (kind === 'droid') {
      // Droid selects its model per session (`factory-droids/custom:<id>`) and reads its home from FACTORY_HOME_OVERRIDE.
      const row = HARNESS_ROWS['factory-droids']
      const launch = rowLaunch(row, 'droid-jsonrpc')
      // The row's droid `unattendedArgs` is the flag alone; a one-shot turn takes the whole argv with it.
      const unattendedArgs = [...launch.args, ...(launch.unattendedArgs ?? [])]
      registry.register(new WireBackend({ name: harness, alias: name, bin: config.droidBin, launch: { ...launch, unattendedArgs }, row,
        hooks: { session: { models: true }, envPassthrough: ['FACTORY_HOME_OVERRIDE'] }, timeoutMs: config.cliTimeoutMsDefault, jailEnv }))
    } else if (kind === 'exo') {
      registry.register(new ExoBackend({ bin: config.exoBin, timeoutMs: config.cliTimeoutMsDefault, jailEnv }))
    } else if (kind === 'openclaw') {
      const row = HARNESS_ROWS.openclaw
      registry.register(new WireBackend({ name: harness, bin: config.openclawBin, launch: rowLaunch(row, 'acp'), row,
        timeoutMs: config.cliTimeoutMsDefault, jailEnv }))
    } else if (kind === 'prime') {
      registry.register(new PrimeBackend({
        bin: config.primeBin,
        timeoutMs: config.primeTimeoutMs,
        stateDir: join(config.dataDir, name),
        ...(config.primeModelsJson ? { modelsJsonPath: config.primeModelsJson } : {}),
        ...(config.primePersistentAgentDir ? { persistentAgentDir: config.primePersistentAgentDir } : {}),
        jailEnv,
      }))
    }
  }
  if (config.backends.has('claudish')) {
    if (!config.claudishUrl) {
      throw new Error('claudish backend enabled but CLAUDISH_URL is not set')
    }
    registry.register(new ClaudishBackend({
      bin: config.claudeBin,
      timeoutMs: config.claudeTimeoutMs,
      claudishUrl: config.claudishUrl,
    }))
  }
  if (config.backends.has('sandbox')) {
    if (!config.sandboxApiUrl || !config.sandboxApiKey) {
      throw new Error('sandbox backend enabled but SANDBOX_API_URL + SANDBOX_API_KEY not set')
    }
    registry.register(new SandboxBackend({
      apiUrl: config.sandboxApiUrl,
      apiKey: config.sandboxApiKey,
      timeoutMs: config.sandboxTimeoutMs,
      resolveProfile: (id) => catalog.get(id),
    }))
  }

  // Retained sessions own one provider-native child across turns. The service
  // is created only after every backend is registered so capability discovery
  // and model routing use the same registry as one-shot chat.
  const codexBackend = registry.byName('codex')
  const nativeCatalog = createNativeCatalog(config, codexBackend instanceof CodexBackend ? codexBackend.readCatalog : undefined, cwd)
  // Rows of the turns this Bridge runs, for harnesses that have no hook of their own. Off when config omits it.
  const changes = config.changeLedger ? new ChangeRecorder(config.changeLedger.dir) : undefined
  if (changes) extras.shutdownHooks.unshift(async () => await changes.settled())
  const retained = new RetainedSessionService({ store: sessions, registry, runs, changes, hostConfiguration: config.hostConfiguration, interactionPolicy: config.interactionPolicy, resolveNativeJail: (request, backend) => hostRequestJail(request, backend, jailEnv),
    rawCaptureDir: config.rawCaptureDir,
    observeJournal: onRunRedaction && ((binding, values) => {
      const redactor = privateCopyRedactor(values)
      issuedRedactors.add(redactor)
      const { runId, requestDigest, sessionId, profileDigest, cwd } = binding
      onRunRedaction(Object.freeze({ runId, requestDigest, sessionId, profileDigest, cwd, redact: redactor.redact }))
      observedJournals.set(sessionId, binding)
    }),
    prepareNativeCoordination: (request, backend, signal) => {
      request.jailSpec = hostRequestJail(request, backend, jailEnv)
      return hostServices.prepareMcp(request, backend, mcpSecrets, signal, true)
    },
    admitSubscription: async (request, backend, signal) => {
      await nativeCatalog.admit(request, backend, signal)
      await resolveProfileResources(request, resolveAgentProfile(request, null), backend, signal)
    } })
  extras.shutdownHooks.unshift(async () => await retained.shutdown())
  await continueInterruptedRuns({ store: sessions, runs, registry, durableWriter, jailEnv })

  const app = new Hono()
  const hub = hubOptions ? mountHubMcp(app, hubOptions, hostServices) : undefined, callerTools = mountCallerTools(app)
  if (hub) extras.shutdownHooks.push(async () => hub.close())

  // Bearer guard — only active when BRIDGE_BEARER is set.
  if (config.bearer) {
    const expected = Buffer.from(config.bearer)
    app.use('*', async (c, next) => {
      if (c.req.path === '/health') return next()
      const header = c.req.header('authorization') ?? ''
      const supplied = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '')
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return c.json({ error: { message: 'Unauthorized', type: 'invalid_authentication_error' } }, 401)
      }
      return next()
    })
  }

  mountHealth(app, { registry, admission, runs })
  // A client that lists the models is about to open sessions (Braid lists them at every launch, seconds before its
  // first task): a backend that keeps a runner ready for a launch it has seen starts it now.
  app.use('/v1/models', async (c, next) => {
    await next()
    if (c.req.method !== 'GET' || c.res.status >= 400) return
    for (const backend of registry.all()) {
      try { (backend as Partial<NativeSessionBackend>).expectSessions?.() } catch {}
    }
  })
  const models = mountModels(app, { registry, catalog, opencodeBin: config.opencodeBin, piBin: config.piBin, cwd, describe: nativeCatalog.describe,
    bins: Object.fromEntries(localHarnesses.map(([name, harness]) => [harness, config[`${name}Bin`]])),
    seats: () => detectLocalSeats({ config, cwd }) })
  mountSessions(app, { sessions, retained, observedJournals })
  mountRetainedSessions(app, retained, { includeSessionList: false })
  mountRuns(app, { runs, retainedRuns: retained, retainedStore: sessions }); mountInteractive(app, { config, cwd, shutdownHooks: extras.shutdownHooks })
  mountProfiles(app, { catalog }); mountResponses(app)
  mountChatCompletions(app, {
    registry, callerTools,
    onRunRedaction: (binding, values, request) => {
      const backend = registry.resolve(request.model)?.name
      const local = backend !== undefined && anyBackendSpawnsOnHost([backend]) && request.execution?.kind !== 'sandbox'
      const previous = local && binding.sessionId ? sessions.get(binding.sessionId, backend) : null
      const prior = nativeRedactionHistorySchema.safeParse(previous?.metadata.native_redaction_history)
      // The turn always runs. When this Bridge cannot name every private value the native conversation
      // may hold, the run keeps no retained copy, and the unchanged history row withholds later turns too.
      let withheld: string | undefined
      if (local && previous) {
        const marker = prior.success ? prior.data : undefined
        const authority = marker && nativeRedactors.get(`${marker.runId}:${marker.requestDigest}`)?.binding
        if (!marker && previous.internalId && sessions.findContextTransferBySessionId(previous.externalId)) {
          withheld = 'native-context-import-without-redaction-provenance'
        } else if ((!marker && previous.internalId) || (marker && (
          marker.sessionId !== binding.sessionId || marker.profileDigest !== binding.profileDigest || marker.cwd !== binding.cwd ||
          (marker.protectedHistory && (marker.epoch !== nativeRedactionEpoch || !authority ||
            authority.sessionId !== marker.sessionId || authority.profileDigest !== marker.profileDigest || authority.cwd !== marker.cwd))
        ))) withheld = 'native-redaction-history-unavailable'
      }
      const conversation = conversationOf(binding)
      const previousKey = conversation && latestRunOf.get(conversation)
      const previousAuthority = previousKey ? nativeRedactors.get(previousKey)?.authority : undefined
      const authority = previousAuthority ?? new Set<string>()
      for (const value of values) authority.add(value)
      const redactor = privateCopyRedactor(() => [...authority])
      const key = `${binding.runId}:${binding.requestDigest}`
      nativeRedactors.set(key, { binding, authority, redactor, ...(withheld && { withheld }) })
      runOfRequest.set(request, key)
      try {
        const refuse = () => { throw new Error(`Retained native copies are withheld: ${withheld}`) }
        if (onRunRedaction) { issuedRedactors.add(redactor); onRunRedaction(Object.freeze({ ...binding, redact: withheld ? refuse : redactor.redact })) }
        if (local && binding.sessionId && !withheld) sessions.remember({ externalId: binding.sessionId, backend, model: request.model,
          cwd: binding.cwd, metadata: { native_redaction_history: {
            schema: 'cli-bridge.native-redaction-history.v1', protectedHistory: !!authority.size || (prior.success && prior.data.protectedHistory),
            epoch: nativeRedactionEpoch, runId: binding.runId, requestDigest: binding.requestDigest,
            sessionId: binding.sessionId, profileDigest: binding.profileDigest, cwd: binding.cwd,
          } } })
        if (conversation) {
          latestRunOf.set(conversation, key)
          if (previousKey && previousKey !== key && nativeRedactors.get(previousKey)?.ended) nativeRedactors.delete(previousKey)
        }
      }
      catch {
        redactor.close(); nativeRedactors.delete(key); issuedRedactors.delete(redactor)
        if (!previousAuthority) authority.clear()
        throw new Error('Trusted native redaction authority is unavailable')
      }
      // One chunk-safe pre-parser filter receives all credentials this exact conversation has admitted.
      return { values: [...authority], ...(withheld && { withheld }) }
    },
    // Native copies share the raw-capture directory, whose operator owns retention; unset, none is made.
    rawCaptureDir: config.rawCaptureDir ?? null,
    captureNative: async (input) => {
      const source = nativeRedactors.get(`${input.snapshot.id}:${input.snapshot.requestDigest}`)
      const root = config.rawCaptureDir
      if (source?.withheld || !root) return { status: 'unavailable', reason: source?.withheld ?? 'native-capture-not-configured' }
      return captureTerminalNativeFamily({ ...input, root, opencodeExecutable: config.opencodeBin,
        redact: (bytes) => {
          const exact = source?.binding
          if (!exact || exact.sessionId !== input.snapshot.sessionId || exact.cwd !== input.cwd || exact.profileDigest !== input.profileDigest) {
            throw new Error('Native producer has no exact private redaction authority')
          }
          return source!.redactor.redact(bytes)
        },
      })
    },
    sessions,
    retainedRuns: sessions,
    durableWriter: durableWriter ?? undefined,
    contextTransfers: retained,
    changes,
    runs,
    admission,
    admissionReservedClients: config.admissionReservedClients,
    jailEnv,
    admitSubscription: async (request, backend, signal) => {
      await nativeCatalog.admit(request, backend, signal)
      await resolveProfileResources(request, resolveAgentProfile(request, null), backend, signal)
      const releaseHub = await hub?.prepare(request, signal, backend)
      let releaseCaller: (() => void) | undefined
      try {
        releaseCaller = await hostServices.prepareCallerTools(request, backend)
        const releaseMcp = await hostServices.prepareMcp(request, backend, mcpSecrets, signal)
        return () => {
          try { releaseRunRedaction(request) } finally {
            try { releaseMcp() } finally { try { releaseHub?.() } finally { releaseCaller?.() } }
          }
        }
      } catch (error) {
        try { releaseHub?.() } finally { releaseCaller?.() }
        throw error
      }
    },
    trace: new TraceEmitter({
      sink: config.trace.enabled ? new JsonlSpanSink(config.trace) : nullSpanSink,
      maxToolSpans: config.trace.maxToolSpans,
    }),
  })
  mountCadRender(app)
  mountImagesGenerate(app)
  mountMetrics(app)

  const hostPolicy = Object.freeze({
    schema: 'cli-bridge.host-policy.v1',
    subscriptionsOnly: config.subscriptionsOnly,
    bearerRequired: Boolean(config.bearer),
    jail: Object.freeze({ mode: config.jailMode, fallback: config.jailFallback,
      network: Object.freeze({ default: config.jailNetwork ?? 'none', ceiling: config.jailNetwork ?? 'router' }) }),
    trustedPorts: Object.freeze({ privateMcpSecrets: typeof mcpSecrets?.get === 'function', hub: hub !== undefined }),
  })

  app.get('/', (c) => c.json({
    name: 'cli-bridge',
    version: '0.4.0',
    scheme: 'bridge/<harness>/<model>',
    // Configured enforcement and trusted-port presence, never readiness or grant authority.
    hostPolicy,
    capabilities: BRIDGE_CAPABILITIES,
    backends: registry.all().map(b => b.name),
    endpoints: [
      '/health',
      '/v1/models', '/v1/seats',
      '/v1/chat/completions',
      '/v1/sessions', '/v1/native-sessions',
      '/v1/capabilities',
      '/v1/context-transfers',
      '/v1/context-transfers/:operationId',
      '/v1/context-transfer-environments/:environmentId',
      '/v1/sessions/:id/turns', '/v1/sessions/:id/commands',
      '/v1/sessions/:id/input',
      '/v1/sessions/:id/events',
      '/v1/sessions/:id/status',
      '/v1/sessions/:id/steer',
      '/v1/sessions/:id/cancel',
      '/v1/sessions/:id/detach',
      '/v1/sessions/:id/close',
      '/v1/runs/:id',
      '/v1/runs/:id/events',
      '/v1/runs/:id/cancel',
      '/v1/runs/:runId/interactions/:interactionId/respond',
      '/cad/render',
      '/images/generate',
    ],
  }))

  return { app, sessions, registry, runs, catalog, extras, hostServices, callerTools, warmModels: models.warm }
  } catch (error) {
    try { await disposeApp({ sessions, extras }) } catch (cleanup) {
      throw new UnconfirmedBridgeCleanup([error, cleanup], 'CLI Bridge startup failed and cleanup was not confirmed')
    }
    throw error
  }
}

export type { BridgeServer, StartServerOptions } from './server-options.js'
export { loadConfig, localBackends }
export { detectLocalSeats } from './local-seats.js'
export { listLocalModels } from './local-models.js'

class UnconfirmedBridgeCleanup extends AggregateError {}

async function disposeApp(built: Pick<Awaited<ReturnType<typeof buildApp>>, 'sessions' | 'extras'>): Promise<void> {
  const errors: unknown[] = []
  // Retained runs settle before the durable writer and database close.
  for (const hook of built.extras.shutdownHooks) {
    try { await hook() } catch (error) { errors.push(error) }
  }
  try { built.sessions.close() } catch (error) { errors.push(error) }
  if (errors.length) throw new AggregateError(errors, 'CLI Bridge shutdown could not confirm all owned resources closed')
}

export async function startServer(options: StartServerOptions = {}): Promise<BridgeServer> {
  const config = structuredClone(options.config ?? loadConfig())
  // A start that names no backends serves the runners this user is signed in to, and says which.
  const chosen = !options.config && process.env.BRIDGE_BACKENDS === undefined
  if (chosen) config.backends = await signedInBackends(config, options.cwd)
  if (chosen && !options.quiet) console.log(`[cli-bridge] BRIDGE_BACKENDS is unset; signed-in runners: ${[...config.backends].join(', ')}`)
  const jailBackend = config.jailBackend ?? 'bwrap'
  config.jailBackend = jailBackend
  const selectedJail = selectJailBackend(process.platform, jailBackend)
  const cwd = resolve(options.cwd ?? process.cwd())
  assertListenerConfig(config, true)
  assertHostConfiguration(config)
  const executors = config.executors ?? executorLimitsFromEnv(process.env)
  assertExecutorLimits(executors)
  const jailFloor = config.jailMode
  if (jailFloor !== 'off' && anyBackendSpawnsOnHost(config.backends) && !(await selectedJail.isAvailable())) {
    if (config.jailFallback === 'warn') {
      console.warn(`[cli-bridge] WARNING: jail floor '${jailFloor}' is unavailable; requests run UNCONFINED (BRIDGE_JAIL_FALLBACK=warn).`)
    } else {
      throw new Error(`CLI Bridge jail floor '${jailFloor}' is unavailable. Enable a supported jail backend, or unset the jail floor.`)
    }
  }
  const dataDirectoryLock = acquireDataDirectoryLock(config.dataDir)
  let instanceLock: InstanceLock | undefined
  let built: Awaited<ReturnType<typeof buildApp>>
  const release = () => { instanceLock?.release(); dataDirectoryLock.release() }
  try {
    // The OS owns ephemeral listener allocation; a shared port-0 pidfile would serialize unrelated embedded servers.
    if (config.port !== 0) instanceLock = acquireInstanceLock(config.port)
    reapStalePrivateTemporaryRoots()
    // Before any backend can spawn: interrupted-run recovery in buildApp already may.
    configureScopedHostExecutor(executors.scope)
    configureHostExecutor(executors.host)
    built = await buildApp({ ...config, dataDir: dataDirectoryLock.dataDir }, cwd, options.hub, options.mcpSecrets, options.onRunRedaction, options.quiet)
  } catch (error) {
    if (!(error instanceof UnconfirmedBridgeCleanup)) release()
    throw error
  }
  let server: ReturnType<typeof serve>
  try {
    server = serve({
    fetch: ((request: Request, info?: { incoming?: import('node:http').IncomingMessage }) => {
      if (info?.incoming) bindIncomingRequest(request, info.incoming)
      return built.app.fetch(request)
    }) as typeof built.app.fetch,
    hostname: config.host,
    port: config.port,
    // Native run policy owns the execution deadline, including long streaming turns.
    serverOptions: { requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0 },
    })
  } catch (error) {
    try { await disposeApp(built) } catch (cleanup) {
      throw new UnconfirmedBridgeCleanup([error, cleanup], 'CLI Bridge startup failed and cleanup was not confirmed')
    }
    release()
    throw error
  }
  let closed: Promise<void> | undefined
  const detach = () => {
    process.off('exit', release)
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
    process.off('unhandledRejection', unhandledRejection)
    process.off('uncaughtException', uncaughtException)
  }
  const close = (): Promise<void> => closed ??= (async () => {
    detach()
    const stopped = new Promise<void>((resolve, reject) => server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
      else resolve()
    }))
    // Keep the listener rejection handled while awaiting native work shutdown.
    void stopped.catch(() => {})
    try {
      await disposeApp(built)
    } finally {
      if ('closeAllConnections' in server) server.closeAllConnections()
      await stopped
    }
    release()
  })()
  const shutdown = () => {
    const timer = setTimeout(() => process.exit(1), 5000).unref()
    void close().then(() => { clearTimeout(timer); process.exit(0) }, (error) => {
      console.error('[cli-bridge] shutdown failed', error)
      process.exit(1)
    })
  }
  const unhandledRejection = (reason: unknown) => {
    console.error('[cli-bridge] unhandledRejection — keeping process alive', reason instanceof Error ? reason.message : String(reason))
  }
  const uncaughtException = (error: Error) => {
    console.error('[cli-bridge] uncaughtException', error.message)
    if (isFatalServerStartupError(error)) process.exit(1)
  }
  try {
    if (!server.listening) await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
  } catch (error) {
    try { await close() } catch (cleanup) {
      throw new UnconfirmedBridgeCleanup([error, cleanup], 'CLI Bridge startup failed and cleanup was not confirmed')
    }
    throw error
  }
  const address = server.address()
  if (!address || typeof address === 'string') {
    await close()
    throw new Error('CLI Bridge listener has no TCP address')
  }
  const host = address.address.includes(':') ? `[${address.address}]` : address.address
  const url = `http://${host}:${address.port}`
  built.hostServices.bindListener(url)
  built.callerTools.bindListener(url)
  // The `cli-bridge` command's own start, configured by its environment: its client's first act is the model listing
  // (Braid's setup screen waits for it), so that read starts with the listener. A host that embeds the Bridge with its
  // own config starts no native process before a request.
  if (!options.config) built.warmModels()
  if (options.handleSignals !== false) {
    process.once('exit', release)
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
    process.on('unhandledRejection', unhandledRejection)
    process.on('uncaughtException', uncaughtException)
  }
  if (!options.quiet) {
    console.log(`[cli-bridge] listening on ${url} (host=${config.host})`)
    console.log(`[cli-bridge] backends: ${[...config.backends].join(', ')}`)
    console.log(`[cli-bridge] bearer: ${config.bearer ? 'required' : 'none (loopback only)'}`)
    console.log(`[cli-bridge] host admission: maxActive=${config.admission.maxActive} maxQueue=${config.admission.maxQueue}/class reservedActive=${config.admission.reservedActive} queueTimeoutMs=${config.admission.queueTimeoutMs} bulkQueueTimeoutMs=${config.admission.bulkQueueTimeoutMs}`)
    console.log(`[cli-bridge] reserved-lane clients: ${config.admissionReservedClients.join(', ') || 'none'}`)
    const { host: hostLimits, scope } = executors
    const waits = (limits: { acquireDeadlineMs: number; maxAcquireDeadlineMs: number }) =>
      `acquireDeadlineMs=${limits.acquireDeadlineMs} maxAcquireDeadlineMs=${limits.maxAcquireDeadlineMs}`
    console.log(`[cli-bridge] host executor: max=${hostLimits.maxConcurrency} ${waits(hostLimits)}`)
    console.log(`[cli-bridge] scoped executor: max=${scope.maxConcurrency} reserved=${scope.reservedConcurrency} ${waits(scope)}`)
    if (scope.maxConcurrency < config.admission.maxActive) console.warn(`[cli-bridge] admission maxActive=${config.admission.maxActive} exceeds scoped-executor concurrency=${scope.maxConcurrency}; lower BRIDGE_HOST_CHAT_MAX_ACTIVE or raise CLI_BRIDGE_SCOPE_MAX_CONCURRENCY.`)
    if (config.admission.reservedActive > 0 && scope.reservedConcurrency === 0) console.warn('[cli-bridge] admission reserves a lane but the executor does not; set CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY.')
    console.log(config.trace.enabled ? `[cli-bridge] traces: ${config.trace.file} (max ${config.trace.maxBytes} bytes × ${config.trace.maxFiles} files)` : '[cli-bridge] traces: off (BRIDGE_TRACE=off)')
    console.log(`[cli-bridge] jail default: ${jailFloor} backend=${selectedJail.name}${jailFloor !== 'off' ? ` root=${config.jailRoot ?? '<cwd>/.agent-home'}` : ''}`)
  }
  const { registerCoordinationEndpoint, registerPrivateMcpEndpoint } = built.hostServices
  return { url, close, registerCoordinationEndpoint, registerPrivateMcpEndpoint }
}

if (import.meta.url === `file://${process.argv[1]}`) await startServer()

function isFatalServerStartupError(err: Error): boolean {
  if (err instanceof InstanceLockError) return true
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EADDRINUSE' || code === 'EACCES' || /listen|address already in use|already running on port/i.test(err.message)
}
