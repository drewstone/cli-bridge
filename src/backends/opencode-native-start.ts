import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentOutputSchema, nativeReasoningControl, type AgentEnvironmentCapabilities } from '@tangle-network/agent-interface'
import type { ChatRequest, NativeSession, RetainedLaunchCapture } from './types.js'
import { BackendError } from './types.js'
import { OpencodeNativeSession, type OpencodeModelRef } from './opencode-native-session.js'
import { OPENCODE_ENV_PASSTHROUGH_KEYS, opencodeInstallDir, opencodeModelSpec, opencodeOutputTokenEnv,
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
import { opencodeDatabaseEnv, opencodeDelegationDatabase } from './opencode-database.js'
import { openCodeCodingPlanLaunch, opencodePlanParentEnv } from './opencode-coding-plan.js'
import { prepareOpencodePluginPackage } from './opencode-plugin-deps.js'
import { opencodeDelegatesWithDenials, opencodeProfileDenies } from './opencode-permissions.js'
import { importOpenCodeProjectAgents } from './opencode-project-agents.js'

const SERVE_SOCKET_SHIM = fileURLToPath(new URL('./opencode-serve-socket.mjs', import.meta.url))
/** Read by the shim: stop the server when the Bridge's end of its stdin closes. */
const SERVE_SOCKET_FOLLOW_STDIN_ENV = 'OPENCODE_SERVE_SOCKET_FOLLOW_STDIN'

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

/** A started server with its process and profile receipt, as the turn that claims it publishes them. */
export type OpencodeStandbySession = OpencodeNativeSession & {
  readonly runner: { readonly pid: number | undefined; readonly scope?: string }
  /** Parked while the server waits; absent on an executor that has no slots to park. */
  readonly executorSlot?: ExecutorSlot
  readonly receipt?: ChatRequest['profile_materialization_receipt']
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
    const native = new OpencodeNativeSession(spawned, {
      capabilities: opencodeNativeCapabilities(),
      textOnlyAgent,
      stateless: Boolean(options.standby),
      denies,
      outputSchema,
      socketPath,
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      model,
      ...(variant ? { variant } : {}),
      resumeSessionId: session?.internalId || null,
      ...(outputTokenCap === undefined ? {} : { outputTokenCap }),
      cleanup,
    })
    const runner = { pid: spawned.child.pid, ...(spawned.scope ? { scope: spawned.scope } : {}) }
    spawned = null
    sessionOwnsFiles = true
    try {
      if (options.standby || options.prestart) {
        // The session is created when a turn claims the server, so an unclaimed one leaves no session behind.
        await native.connect(signal)
        await native.warm()
      } else await native.start(signal)
    } catch (error) {
      await native.close().catch(() => {})
      throw error
    }
    const captureTurn: NativeSession['captureTurn'] = options.capture
      ? (snapshot) => capture
        ? capture.turn(snapshot, native.providerSessionId(), native.capturedMessageId)
        : Promise.resolve({ status: 'unavailable', reason: session?.internalId
            ? 'native-redaction-history-unavailable' : 'native-execution-binding-unavailable' })
      : undefined
    return Object.assign(native, {
      ...(captureTurn && { captureTurn }),
      runner,
      ...(executorSlot ? { executorSlot } : {}),
      ...(provisioned.receipt ? { receipt: provisioned.receipt } : {}),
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

/** `<provider>/<model>` as opencode's prompt body names it. */
function opencodeModelRef(spec: string): OpencodeModelRef {
  const slash = spec.indexOf('/')
  if (slash <= 0 || slash === spec.length - 1) {
    throw new BackendError(`backend opencode needs opencode/<provider>/<model> for a retained session; got ${JSON.stringify(spec)}`,
      'not_configured', undefined, { providerDispatch: 'not_started' })
  }
  return { providerID: spec.slice(0, slash), modelID: spec.slice(slash + 1) }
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
