import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentOutputSchema, canonicalCandidateDigest, nativeReasoningControl, type AgentEnvironmentCapabilities } from '@tangle-network/agent-interface'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow, WireLaunch } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { readControl, record, warmOpenCodeServer } from '@tangle-network/sdk-cli-runner/wire/opencode-http'
import type { PermissionRule, Transport } from '@tangle-network/sdk-cli-runner/wire/types'
import type { ChatRequest, NativeSession, RetainedLaunchCapture } from './types.js'
import { BackendError } from './types.js'
import { LIVE_TURN_SETTLED, LIVE_WIRE_EVENT, LiveNativeSession } from './live-session-native.js'
import { OPENCODE_MODEL_SIGNAL } from './opencode-model-observations.js'
import { OPENCODE_ENV_PASSTHROUGH_KEYS, RETRY_SIGNAL_TYPE, TOOL_START_SIGNAL_TYPE, opencodeInstallDir, opencodeModelSpec, opencodeOutputTokenEnv,
  opencodeOutputTokenFlag } from './opencode.js'
import { admitNativeSubscription, pinProtectedOpenCodeTurn, profileExecutionIdentity, provisionProfileWorkspace, resolveAgentProfile,
  resolveRequestedReasoningEffort } from './profile-support.js'
import { materializeMcpServersForOpencode, resolveMcpServers } from './profile-mcp.js'
import { registerJailReadable, registerJailWritable } from '../jail/index.js'
import { hostRequestJail } from '../jail/host-request.js'
import { toolchainReadPaths } from '../jail/linux-paths.js'
import { MAX_ENV_VALUE_BYTES } from '../executors/host.js'
import { OPENCODE_CONFIG_READ } from '../opencode-reads.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { retainedNativeCapture } from '../executors/retained-native-capture.js'
import { resolveSpawnerCwd, type ExecutorSlot, type Spawner } from '../executors/types.js'
import { createPrivateTemporaryRoot } from '../runtime/private-temporary.js'
import { assertModeSupported } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'
import { overlayOpencodeTextOnlyToolSurface } from './opencode-text-only.js'
import { opencodeConfirmsPolicy, opencodeDelegatesWithDenials, opencodeProfileDenies } from './opencode-permissions.js'
import { importOpenCodeProjectAgents } from './opencode-project-agents.js'
import { opencodeDatabaseEnv, opencodeDelegationDatabase } from './opencode-database.js'
import { openCodeCodingPlanLaunch, opencodePlanParentEnv } from './opencode-coding-plan.js'
import { prepareOpencodePluginPackage } from './opencode-plugin-deps.js'

const SERVE_SOCKET_SHIM = fileURLToPath(new URL('./opencode-serve-socket.mjs', import.meta.url))
/** Read by the shim: stop the server when the Bridge's end of its stdin closes. */
const SERVE_SOCKET_FOLLOW_STDIN_ENV = 'OPENCODE_SERVE_SOCKET_FOLLOW_STDIN'
/** The shim's line once the server answers on its socket. */
const READY_LINE = 'cli-bridge.opencode-serve'
const READY_TIMEOUT_MS = 60_000
const CONTROL_TIMEOUT_MS = 30_000
/** A stateless server has no retained interaction responder. */
const UNATTENDED_TOOL_RULES: PermissionRule[] = ['question', 'plan_enter', 'plan_exit']
  .map((permission) => ({ permission, pattern: '*', action: 'deny' as const }))

/** OpenCode's session wire, from its registry row: the shared `opencode-http` driver serves it. */
const OPENCODE_LAUNCH = (() => {
  const row = (HARNESS_ROWS as Readonly<Record<string, HarnessRow>>).opencode
  const launch = row?.wires.find((wire): wire is Extract<WireLaunch, { kind: 'opencode-http' }> => wire.kind === 'opencode-http')
  if (!launch) throw new Error('the registry row of opencode has no opencode-http launch')
  return launch
})()

export interface OpencodeNativeStartOptions {
  bin: string
  capture?: RetainedLaunchCapture
  spawner: Spawner
  jailEnv?: NodeJS.ProcessEnv
  /** The installed OpenCode's version, so its plugin package can be in place before it starts. */
  version?: string
  stateDir?: string
  /** Start a server for one stateless turn that has not arrived yet (opencode-standby.ts). */
  standby?: OpencodeStandbyLaunch
  /**
   * Start a new retained session's server before the session exists (`opencodeSessionLaunchKey`). It waits loaded,
   * with no OpenCode session and no executor slot; the session that claims it takes a slot and opens one.
   */
  prestart?: true
}

/** What a one-shot `opencode run` launch has that a retained session's does not. */
export interface OpencodeStandbyLaunch {
  /** The turn's own environment: its output cap and its run timeout. */
  env: NodeJS.ProcessEnv
  /** Writes the turn's plugins into its private config directory. */
  prepareConfigDir(configDir: string | undefined): void
}

/**
 * A started server with its process and profile receipt, as the turn that claims it publishes them. Its OpenCode
 * session opens on the shared driver at `openSession`: a standby or prestarted server waits warm without one.
 */
export type OpencodeStandbySession = LiveNativeSession & {
  /** Open the OpenCode session this server's turns run in. */
  openSession(signal?: AbortSignal): Promise<void>
  /** The per-call output cap the server was started with, when the Bridge set one. */
  readonly outputTokenCap?: number
  /** The signal that ended the server, or `exit <n>` for a status above 128; null while it runs `waitMs` from now. */
  killedBy(waitMs: number): Promise<string | null>
  readonly runner: { readonly pid: number | undefined; readonly scope?: string }
  /** Parked while the server waits; absent on an executor that has no slots to park. */
  readonly executorSlot?: ExecutorSlot
  readonly profileReceipt?: ChatRequest['profile_materialization_receipt']
}

/**
 * One retained `opencode serve` per session, launched like a one-shot `opencode run`: the same
 * host jail and relay, private profile config, MCP config and subscription admission.
 */
export async function startOpencodeNativeSession(
  options: OpencodeNativeStartOptions,
  req: ChatRequest,
  session: SessionRecord | null,
  signal?: AbortSignal,
): Promise<OpencodeStandbySession> {
  const outputSchema = agentOutputSchema.optional().parse(req.providerOptions?.outputSchema)
  assertModeSupported('opencode', req.mode ?? 'byob', ['byob'],
    'opencode hosted-safe requires a verified per-provider tool-disable flag path')
  const spec = opencodeModelSpec(req.model)
  const model = spec ? opencodeModelRef(spec) : null
  const cwd = resolveSpawnerCwd(options.spawner, req.cwd ?? session?.cwd ?? undefined)
  // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
  // A standby copies a turn the route already resolved to no jail.
  if (!options.standby) req.jailSpec ??= hostRequestJail(req, 'opencode', options.jailEnv ?? process.env)
  const variant = nativeReasoningControl('opencode', resolveRequestedReasoningEffort(req, session), spec ?? undefined)
  const profile = resolveAgentProfile(req, session)
  const denies = opencodeProfileDenies(profile)
  // A retained session's server runs every model call at its profile's cap, as `opencode run` does. A standby's
  // environment carries its turn's own (`standbyStarter`), and its turn reports its own cap.
  const outputTokenCap = options.standby ? undefined : opencodeOutputTokenFlag(null, profile)
  const outputTokenEnv = opencodeOutputTokenEnv(outputTokenCap)

  const cleanups: Array<() => void | Promise<void>> = []
  const cleanup = async (): Promise<void> => {
    const failures: unknown[] = []
    for (const release of cleanups.splice(0).reverse()) {
      try { await release() } catch (error) { failures.push(error) }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'opencode native session file cleanup failed')
  }
  let spawned: Awaited<ReturnType<Spawner>> | null = null
  let sessionOwnsFiles = false
  try {
    const provisioned = provisionProfileWorkspace(req, session, 'opencode', cwd,
      profileExecutionIdentity(req, session, 'opencode', variant))
    if (provisioned.cleanup) cleanups.push(() => provisioned.cleanup?.())
    if (!options.standby && opencodeDelegatesWithDenials(denies)) {
      const protectedModel = req.subscriptionAdmission || req.protectedModelCredential ? spec : undefined
      await importOpenCodeProjectAgents(profile, cwd, provisioned.env.OPENCODE_CONFIG_DIR, protectedModel)
    }
    options.standby?.prepareConfigDir(provisioned.env.OPENCODE_CONFIG_DIR)
    // opencode's plan carries launch flags only for an `--agent` binding cli-bridge never asks for; `serve` takes none.
    if (provisioned.flags.length > 0) {
      throw new BackendError(`opencode serve cannot apply profile launch flags: ${provisioned.flags.join(' ')}`, 'capability_denied')
    }
    // A plugin waits for every active config directory's native dependency installation.
    // Read an unrestricted project's effective policy before starting its server.
    const readProjectPolicy = !options.standby && !profile && !!cwd && hasProjectConfigDirectory(cwd)
    const mcp = materializeMcpServersForOpencode(
      resolveMcpServers(req, session, { backend: 'opencode', privateMcpConfig: true }),
      profile?.permissions, profile?.tools, !options.standby, denies.map(rule => rule.permission), !options.standby && !readProjectPolicy)
    if (mcp) {
      cleanups.push(() => mcp.cleanup())
      registerJailReadable(req.jailSpec, dirname(mcp.configPath))
    }
    const socketRoot = createPrivateTemporaryRoot(tmpdir(), '.cli-bridge-ocs-')
    cleanups.push(() => socketRoot.cleanup())
    registerJailWritable(req.jailSpec, socketRoot.path)
    // The jail derives its toolchain paths from the spawned binary, which is node running the shim.
    registerJailReadable(req.jailSpec, opencodeInstallDir(), SERVE_SOCKET_SHIM,
      ...(readProjectPolicy ? ['opencode-policy-config.mjs', 'opencode-tool-selector.mjs'].map(name => join(dirname(SERVE_SOCKET_SHIM), name)) : []),
      ...(req.jailSpec ? toolchainReadPaths(options.bin, req.jailSpec.projectDir) : []))
    const socketPath = join(socketRoot.path, 's')
    const password = randomBytes(24).toString('hex')
    const databaseGeneration = !options.standby && opencodeDelegatesWithDenials(denies) ? randomUUID() : undefined
    const database = databaseGeneration
      ? { OPENCODE_DB: opencodeDelegationDatabase(req, session, options.stateDir, databaseGeneration) }
      : opencodeDatabaseEnv(req, session)
    const env: NodeJS.ProcessEnv = {
      ...opencodePlanParentEnv(req, spec),
      ...provisioned.env,
      ...database,
      ...(mcp ? { OPENCODE_CONFIG: mcp.configPath } : {}),
      ...outputTokenEnv,
      ...options.standby?.env,
      ...(!options.standby && { OPENCODE_CLIENT: 'cli', OPENCODE_ENABLE_QUESTION_TOOL: 'true', OPENCODE_EXPERIMENTAL_PLAN_MODE: 'true' }),
      OPENCODE_SERVER_USERNAME: 'opencode',
      OPENCODE_SERVER_PASSWORD: password,
      // The server stops with the Bridge: no run record names a server no turn has claimed.
      ...(options.standby || options.prestart ? { [SERVE_SOCKET_FOLLOW_STDIN_ENV]: '1' } : {}),
    }
    pinProtectedOpenCodeTurn(req, spec, env)
    // An optional control may exceed the host's environment limit even when the normal session fits.
    let textOnlyAgent: string | BackendError
    // A one-shot turn's config carries the text-only agent only when the turn asks for it.
    if (options.standby && req.toolChoice !== 'none') {
      textOnlyAgent = new BackendError('this opencode turn was started without the text-only agent', 'upstream')
    } else try { textOnlyAgent = overlayOpencodeTextOnlyToolSurface(env, provisioned.opencodePrimaryAgentFile) }
    catch (error) {
      // The one-shot launch refuses a text-only turn it cannot bind; so does its standby.
      if (options.standby || !(error instanceof BackendError)) throw error
      textOnlyAgent = error
    }
    const args = [SERVE_SOCKET_SHIM, socketPath,
      ...(readProjectPolicy ? ['--review-project', String(MAX_ENV_VALUE_BYTES), ...OPENCODE_CONFIG_READ] : []), '--', options.bin, 'serve', '--port', '0', '--hostname', '127.0.0.1']
    const invocation = { env, args, envPassthroughKeys: OPENCODE_ENV_PASSTHROUGH_KEYS, flags: provisioned.flags,
      cwd: cwd ?? process.cwd(), model: req.model, executor: options.spawner.executionEnvironment }
    await admitNativeSubscription(req, invocation)
    req.subscriptionAdmission?.require()
    const codingPlan = await openCodeCodingPlanLaunch(req, spec, env)
    if (codingPlan) cleanups.push(codingPlan.close)
    await prepareOpencodePluginPackage(options.version, codingPlan?.env ?? env)
    // A resumed database can contain values this process has never admitted. Never copy it on trust.
    const capture = options.capture && req.jailSpec && cwd && !session?.internalId
      ? retainedNativeCapture(options.capture, req, cwd, 'opencode', options.spawner, [
          password, Buffer.from(`opencode:${password}`).toString('base64'),
          ...(codingPlan ? [codingPlan.scopedApiKey] : []),
          ...(req.protectedModelCredential ? [req.protectedModelCredential.token] : []),
        ], options.bin)
      : undefined
    if (capture) cleanups.push(capture.close)
    spawned = await (capture?.spawn ?? options.spawner)(process.execPath, args, {
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(options.standby || capture ? { nativeStore: 'opencode' as const } : {}),
      ...(databaseGeneration && { opencodeDatabaseGeneration: databaseGeneration }),
      envPassthroughKeys: OPENCODE_ENV_PASSTHROUGH_KEYS,
      cwd,
      env: codingPlan?.env ?? env,
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: codingPlan?.jail ?? req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
    })
    // A server waiting for its turn holds no executor slot: it never keeps one from another backend's turn or a
    // retained session. The turn that claims it takes a slot again before its prompt goes out (`executorSlot.resume`).
    const executorSlot = options.standby || options.prestart ? spawned.slot : undefined
    executorSlot?.park()
    const spawnError = spawned.spawnError?.()
    if (spawnError || !spawned.child.stdout)
      throw new BackendError('opencode serve failed to start with a stdout pipe', 'upstream', spawnError)
    const http = { baseUrl: 'http://opencode', authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, socketPath }
    const ready = serverReady(spawned.child)
    ready.catch(() => {})
    const rules = options.standby ? [...denies, ...UNATTENDED_TOOL_RULES] : denies
    const readSession = async (id: string, signal?: AbortSignal) => {
      const info = record(await readControl(http, `/session/${encodeURIComponent(id)}`, signal))
      if (info.id !== id) throw new BackendError('OpenCode could not confirm the native session identity', 'capability_denied')
      return info
    }
    const native = new LiveNativeSession(OPENCODE_LAUNCH, spawned, {
      name: 'opencode',
      capabilities: opencodeNativeCapabilities(),
      cwd: cwd ?? process.cwd(),
      mcpServers: [],
      resumeSessionId: session?.internalId || null,
      http,
      ...(rules.length > 0 && { permission: rules }),
      ...(!options.standby && { verifyOpenCodePolicy: async (id: string, signal: AbortSignal, review: boolean) => {
        try {
          const [agents, info] = await Promise.all([readControl(http, '/agent', signal, true), readSession(id, signal)])
          if (opencodeConfirmsPolicy(agents, info.permission, denies, review)) return
        } catch {
          signal.throwIfAborted()
          throw new BackendError('OpenCode could not confirm the permission policy of this native session', 'capability_denied')
        }
        throw new BackendError('OpenCode cannot apply the requested review policy to every agent in this session', 'capability_denied')
      } }),
      // A turn with `toolChoice: 'none'` runs as the text-only agent the launch bound, or is refused as `run` refuses it.
      toolChoiceNone: textOnlyAgent instanceof BackendError ? textOnlyAgent
        : { method: 'prompt', params: { control: 'agent', value: textOnlyAgent } },
      ...(outputSchema ? {
        turnControls: [{ method: 'prompt', params: { control: 'outputSchema', value: outputSchema } }],
        outputSchemaDigest: canonicalCandidateDigest(outputSchema),
      } : {}),
      controls: [
        ...(model ? [{ control: 'model' as const, value: model }] : []),
        ...(variant ? [{ control: 'effort' as const, value: variant }] : []),
      ],
      requestTimeoutMs: CONTROL_TIMEOUT_MS,
      cleanup,
    })
    const runner = { pid: spawned.child.pid, ...(spawned.scope ? { scope: spawned.scope } : {}) }
    const child = spawned.child
    spawned = null
    sessionOwnsFiles = true
    const transport: Extract<Transport, { kind: 'http' }> = { kind: 'http', ...http, exited: new Promise(() => {}), kill: () => {} }
    const openSession = async (opening?: AbortSignal): Promise<void> => {
      await native.start(opening)
      if (denies.length === 0) return
      const id = native.providerSessionId()
      const info = id && await readSession(id, opening)
      const accepted = info && Array.isArray(info.permission) ? info.permission.map(record) : []
      if (accepted.length !== rules.length || rules.some((rule, index) => {
        const item = accepted[index]
        return item?.permission !== rule.permission || item.pattern !== rule.pattern || item.action !== rule.action
      })) throw new BackendError('OpenCode did not confirm the requested session permissions', 'capability_denied')
    }
    try {
      await bounded(ready, 'opencode serve readiness', READY_TIMEOUT_MS, signal)
      if (options.standby || options.prestart) {
        // The session is created when a turn claims the server, so an unclaimed one leaves no session behind.
        await warmOpenCodeServer(transport, model ?? undefined, signal)
      } else await openSession(signal)
    } catch (error) {
      await native.close().catch(() => {})
      throw error instanceof BackendError ? error
        : new BackendError(`opencode serve did not start: ${error instanceof Error ? error.message : String(error)}`, 'upstream', error)
    }
    const captureTurn: NativeSession['captureTurn'] = options.capture
      ? (snapshot) => capture
        ? capture.turn(snapshot, native.providerSessionId(), native.capturedMessageId)
        : Promise.resolve({ status: 'unavailable', reason: session?.internalId
            ? 'native-redaction-history-unavailable' : 'native-execution-binding-unavailable' })
      : undefined
    return Object.assign(native, {
      ...(captureTurn && { captureTurn }),
      openSession,
      ...(outputTokenCap === undefined ? {} : { outputTokenCap }),
      killedBy: (waitMs: number) => killedBy(child, waitMs),
      runner,
      ...(executorSlot ? { executorSlot } : {}),
      ...(provisioned.receipt ? { profileReceipt: provisioned.receipt } : {}),
      // A later turn reuses this server, so it re-presents the launch that was admitted.
      async admitSubscription(admission: NonNullable<ChatRequest['subscriptionAdmission']>): Promise<void> {
        await admitNativeSubscription({ ...req, subscriptionAdmission: admission }, invocation)
        admission.require()
      },
    })
  } catch (error) {
    // Until the session is constructed this function owns the process and files; after, its close released them.
    if (spawned) {
      const owned = spawned
      await terminateSpawned(owned).finally(() => owned.release())
    }
    if (!sessionOwnsFiles) await cleanup()
    throw error
  }
}

function hasProjectConfigDirectory(cwd: string): boolean {
  let dir = cwd
  for (;;) {
    if (existsSync(join(dir, '.opencode'))) return true
    const parent = dirname(dir)
    if (dir === parent || existsSync(join(dir, '.git'))) return false
    dir = parent
  }
}

/** `<provider>/<model>`, which opencode's prompt body takes; anything else is refused before a prompt. */
function opencodeModelRef(spec: string): string {
  const slash = spec.indexOf('/')
  if (slash <= 0 || slash === spec.length - 1) {
    throw new BackendError(`backend opencode needs opencode/<provider>/<model> for a retained session; got ${JSON.stringify(spec)}`,
      'not_configured', undefined, { providerDispatch: 'not_started' })
  }
  return spec
}

type Child = Awaited<ReturnType<Spawner>>['child']

/** Resolves on the shim's ready line; rejects when the process ends first. */
function serverReady(child: Child): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stdout = ''
    const done = (): void => {
      child.stdout?.off('data', onData)
      child.off('close', onClose)
    }
    const onData = (chunk: Buffer | string): void => {
      stdout = `${stdout}${chunk.toString()}`.slice(-8_192)
      for (const line of stdout.split('\n')) {
        try {
          if ((JSON.parse(line.trim()) as { type?: unknown } | null)?.type !== READY_LINE) continue
        } catch { continue }
        done()
        resolve()
        return
      }
    }
    const onClose = (): void => { done(); reject(new BackendError('opencode serve exited before it was ready', 'upstream')) }
    child.stdout?.on('data', onData)
    child.once('close', onClose)
  })
}

/** `task`, refused when `timeoutMs` passes or `signal` aborts first. */
async function bounded(task: Promise<void>, what: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BackendError(`${what} timed out after ${timeoutMs}ms`, 'timeout')), timeoutMs)
      timer.unref?.()
      onAbort = () => reject(new BackendError(`${what} was cancelled`, 'aborted'))
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * The signal that ended the server, or `exit <n>` for an exit status above 128 (a shell's report of one); null after a
 * plain exit, or while it still runs `waitMs` from now. Its event stream can break a moment before the process is
 * reaped, so this waits that long for the exit.
 */
async function killedBy(child: Child, waitMs: number): Promise<string | null> {
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        child.off('exit', done)
        resolve()
      }
      const timer = setTimeout(done, waitMs)
      child.once('exit', done)
    })
  }
  return child.signalCode ?? (child.exitCode !== null && child.exitCode > 128 ? `exit ${child.exitCode}` : null)
}

export function opencodeNativeCapabilities(): AgentEnvironmentCapabilities {
  const generic = genericCliBridgeCapabilities('opencode')
  return {
    ...generic,
    structuredOutput: { jsonSchema: true },
    sessions: { continue: true, list: true, messages: true },
    nativeContinuation: { atomicBoundary: true, requestIdempotency: true, admissionControl: true },
    interactions: { kinds: ['permission', 'question', 'plan'], answerFieldTypes: ['select', 'text'], responseScopes: ['interaction'],
      secretAnswers: false, concurrentRequests: false, replay: true, responseIdempotency: true },
    workspace: { ...generic.workspace, read: true, write: true, exec: true, git: true },
  }
}

/**
 * A standby server's live-session frames (live-session-native.ts, on the shared `opencode-http` driver) as the lines
 * `opencode run --format json --thinking` prints for them (opencode 1.19.6, cli/cmd/run.ts) and its signals plugin adds:
 * a finished text or reasoning part, a tool's start and its finished part, each step's receipt after the model that
 * answered it, a retry wait, and the turn's failure. Text and reasoning arrive as deltas; a run of one kind is a part.
 */
export function standbyRunEvents(sessionID: string | null): (frame: Record<string, unknown>) => Record<string, unknown>[] {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  let open: { type: 'text' | 'reasoning'; text: string } | null = null
  const flush = (): Record<string, unknown>[] => {
    const done = open
    open = null
    return done?.text ? [{ type: done.type, timestamp: Date.now(), sessionID, part: { type: done.type, text: done.text } }] : []
  }
  return (frame) => {
    if (frame.type === LIVE_TURN_SETTLED) {
      const lines = flush()
      const error = record(record(frame.native)?.error) ?? (typeof frame.error === 'string' ? { name: 'UnknownError', data: { message: frame.error } } : undefined)
      if (typeof frame.error === 'string' && error) lines.push({ type: 'error', timestamp: Date.now(), sessionID, error })
      return lines
    }
    const event = frame.type === LIVE_WIRE_EVENT ? record(frame.event) : undefined
    if (!event) return []
    if ((event.kind === 'text' || event.kind === 'reasoning') && typeof event.delta === 'string') {
      const lines = open?.type === event.kind ? [] : flush()
      open ??= { type: event.kind, text: '' }
      open.text += event.delta
      return lines
    }
    const lines = flush()
    if (event.kind === 'tool' && typeof event.id === 'string' && typeof event.name === 'string') {
      const call = { type: 'tool', id: event.id, callID: event.id, tool: event.name }
      if (event.phase === 'start') {
        lines.push({ type: TOOL_START_SIGNAL_TYPE, partSession: sessionID, timestamp: Date.now(), part: { ...call, state: { status: 'running', input: event.input } } })
      } else if (event.phase === 'result') {
        const failed = event.isError === true
        lines.push({ type: 'tool_use', timestamp: Date.now(), sessionID, part: { ...call, state: { status: failed ? 'error' : 'completed', input: event.input,
          ...(failed ? { error: event.output } : { output: event.output }), ...(event.exitCode === undefined ? {} : { metadata: { exit: event.exitCode } }) } } })
      }
    } else if (event.kind === 'usage') {
      const step = record(event.record)
      const model = typeof event.model === 'string' ? event.model : ''
      const slash = model.indexOf('/')
      if (slash > 0) lines.push({ type: OPENCODE_MODEL_SIGNAL, sessionID, messageID: record(step?.part)?.messageID,
        providerID: model.slice(0, slash), modelID: model.slice(slash + 1) })
      if (step) lines.push(step)
    } else if (event.kind === 'retry') {
      lines.push({ type: RETRY_SIGNAL_TYPE, sessionID, message: event.message, next: event.next, timestamp: Date.now() })
    }
    return lines
  }
}
