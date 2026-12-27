/**
 * opencode backend — spawns `opencode run --format json` and translates
 * its JSON event stream to OpenAI chat deltas.
 *
 * Model id scheme: `opencode/<rest>` where `<rest>` is opencode's own
 * `provider/model` spec (`anthropic/claude-sonnet-5-5`, `kimi-for-coding`,
 * etc). opencode resolves it via its configured auth.
 *
 * Session resume: external session id maps (via SessionStore) to an
 * opencode session id that opencode prints on startup. We capture it
 * from the event stream and pass `-s <id>` on the next call.
 *
 * Kimi Code: after `opencode auth login kimi` (one-time on the host)
 * and an `opencode-kimi-full` plugin install, the model id
 * `opencode/kimi-for-coding` routes through the Kimi For Coding
 * subscription. No static key needed — opencode handles OAuth + the
 * right headers so Moonshot's backend accepts the call.
 */

import type { BackendFailureReason, ChatDelta, ChatRequest, BackendHealth, NativeSession, NativeSessionBackend } from './types.js'
import { versionHealth } from './health.js'
import { BackendError, JSON_MODE_DIRECTIVE, terminalOutcome, wantsJsonObject } from './types.js'
import { assertModeSupported } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import { overlayOpencodeTextOnlyToolSurface } from './opencode-text-only.js'
import { OPENCODE_MODEL_SIGNAL, OpencodeModelObservations } from './opencode-model-observations.js'
import {
  admitNativeSubscription,
  contextTransferRoute,
  pinProtectedOpenCodeTurn,
  profileExecutionIdentity,
  provisionProfileWorkspace,
  resolveAgentProfile,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import {
  materializeMcpServersForOpencode,
  resolveMcpServers,
} from './profile-mcp.js'
import {
  resolvePromptMessages,
} from './profile-prompt.js'
import { registerJailReadable, registerJailWritable } from '../jail/index.js'
import { createPrivateTemporaryRoot } from '../runtime/private-temporary.js'
import { dirname, join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { contentToText, toolResult } from './content.js'
import { scopedHostExecutorSnapshot, scopedHostSpawner } from '../executors/scoped-host.js'
import { outsideRunCapture } from '../executors/raw-capture.js'
import { hostExecutorSnapshot } from '../executors/host.js'
import { ExecutorSaturatedError, resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertSuccessfulHarnessExit, readProcessLines, waitForHarnessExit } from './process-lines.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { writeStdinPayload } from './stdin-payload.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { nativeReasoningControl, workspaceCwdPathForBase, type ContextTransferRequest } from '@tangle-network/agent-interface'
import type { AgentProfile, AgentProfileModelHints } from '@tangle-network/agent-interface'
import type { ProfilePermissionPath } from './types.js'
import { opencodeDelegatesWithDenials, opencodePermissionRejection, opencodeProfileDenies } from './opencode-permissions.js'
import { assertWorkspacePlanSupported, materializeProfile } from '@tangle-network/agent-profile-materialize'
import { withResolvedResources } from '../profile-resources.js'
import { installOutputCapPlugin, verifiedStepOutput } from './opencode-output-budget.js'
export { outputCapPluginSource } from './opencode-output-budget.js'
import { chatContinuing, runnerDelta, type RunnerWatch } from './runner-continuation.js'
import { opencodeNativeCapabilities, startOpencodeNativeSession, type OpencodeStandbySession } from './opencode-native-start.js'
import { OPENCODE_TURN_SETTLED } from './opencode-native-session.js'
import { OpencodeStandbyPool, opencodeSessionLaunchKey, opencodeSessionLaunchRequest, opencodeStandbyEnabled, opencodeStandbyKey,
  opencodeStandbyRequest } from './opencode-standby.js'
import { hostRequestJail } from '../jail/host-request.js'
import { opencodeDatabaseEnv, opencodeSessionId } from './opencode-database.js'
import { openCodeCodingPlanLaunch, opencodePlanParentEnv, RETRY_WAIT_LIMIT_MS } from './opencode-coding-plan.js'
import { OpencodePluginWarmup, prepareOpencodePluginPackage } from './opencode-plugin-deps.js'
import {
  OPENCODE_NATIVE_IMPORT_VERSIONS,
  OpencodeContextTransfer,
  opencodeSeriesStoreEnv,
  qualifiedOpenCodeVersion,
  validateOpenCodeContextTransfer,
} from './opencode-context-transfer.js'
import type { PreparedContextTransfer } from './types.js'

type UsageReceipt = NonNullable<ChatDelta['usage']>

export interface OpencodeBackendOptions {
  bin: string
  timeoutMs: number
  /** Subprocess spawner. Defaults to host spawn; pass a docker-pooled spawner for parallel-safe execution. */
  spawner?: Spawner
  /** The operator's jail settings, which a retained session resolves its jail from. */
  jailEnv?: NodeJS.ProcessEnv
  /** Retained host state. Native import and its later resume share a store under here. */
  stateDir?: string
}

/** Launches of new retained sessions remembered for `expectSessions`. */
const REMEMBERED_SESSION_LAUNCHES = 2

/**
 * How long after a new retained session starts the server for the next session of its launch starts: after that
 * session's first prompt has gone out, so OpenCode's start does not compete with its first answer for the CPU.
 */
const NEXT_SESSION_SERVER_DELAY_MS = 2_000

/** How long a standby turn whose server stopped waits to read how its process ended, once its scope is stopped. */
const STANDBY_EXIT_WAIT_MS = 2_000

/** The operator's proxy and trust roots, kept through the host sanitizer; these names are not request-controlled. */
export const OPENCODE_ENV_PASSTHROUGH_KEYS: readonly string[] = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']

/** opencode's install root under $HOME, which an fs-jail hides (see `runRunner`). */
export function opencodeInstallDir(): string {
  return process.env.OPENCODE_INSTALL_DIR || join(homedir(), '.opencode')
}

function opencodeTransferChatRequest(request: ContextTransferRequest): ChatRequest {
  const cwd = request.workspace?.cwd
  if (!cwd) throw new BackendError('OpenCode native context import requires an explicit existing host workspace cwd', 'capability_denied')
  return {
    model: contextTransferRoute(request),
    messages: [], agent_profile: request.profile, session_id: request.plan.destination.sessionId,
    cwd: workspaceCwdPathForBase(cwd, 'host', 'OpenCode context transfer'), mode: 'byob',
  }
}

/** opencode's own `provider/model` spec from `opencode/<provider>/<model>`; null for the bare route. */
export function opencodeModelSpec(fullModel: string): string | null {
  const lower = fullModel.toLowerCase()
  if (lower === 'opencode') return null
  if (lower.startsWith('opencode/')) {
    const rest = fullModel.slice('opencode/'.length)
    return rest.length > 0 ? rest : null
  }
  return null
}

export class OpencodeBackend implements NativeSessionBackend {
  readonly name = 'opencode'
  // The retained endpoint checks for this hook to advertise zero-tool support.
  readonly textOnlyTurnRejection: NonNullable<NativeSessionBackend['textOnlyTurnRejection']> = () => undefined
  readonly nativeModes = ['byob'] as const
  readonly defaultExecutionTimeoutMs: number
  // The signal plugin reports a call at its start; it is installed in the turn's private config
  // directory, which every turn with an AgentProfile has (agent-runtime always sends one).
  readonly toolCallSpans = true
  // Verified against the real runner (1.18.30, local recording provider): an explicit
  // `tool_choice: "none"` turn carries zero ambient action tools in its model requests.
  readonly textOnlyToolChoice = true
  private readonly spawner: Spawner
  private installedVersion: string | undefined
  private readonly plugins = new OpencodePluginWarmup()
  private nativeImportProtocolQualified = false
  /** Servers started for the next stateless turn of a launch already seen (opencode-standby.ts). */
  private readonly standbys = new OpencodeStandbyPool()
  /** Servers started for the next new retained session of a launch already seen (`prestartSession`). */
  private readonly sessionServers = new OpencodeStandbyPool()
  /** The launches of the latest new retained sessions, by launch digest, newest last (`expectSessions`). */
  private readonly sessionLaunches = new Map<string, ChatRequest>()
  /** Set by `close`: no server starts after it. */
  private closed = false
  constructor(private readonly opts: OpencodeBackendOptions) {
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.spawner = opts.spawner ?? scopedHostSpawner
  }

  matches(model: string): boolean {
    const m = model.toLowerCase()
    return m === 'opencode' || m.startsWith('opencode/')
  }

  profilePermissionRejection(profile: AgentProfile, path: ProfilePermissionPath): string | undefined {
    return opencodePermissionRejection(profile, path, this.installedVersion)
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    const health = await versionHealth(this.name, this.opts.bin, this.spawner, undefined, signal)
    // The installed import protocol was qualified at these versions. A different
    // binary needs its own proof before advertisement.
    this.installedVersion = health.version
    this.nativeImportProtocolQualified = health.state === 'ready' && qualifiedOpenCodeVersion(health.version) !== undefined
    // Only the real host runner: a test's spawner reports versions no npm install should follow.
    if (!this.closed && health.state === 'ready' && this.spawner === scopedHostSpawner) this.plugins.start(health.version)
    return health
  }

  contextTransferAvailable(): boolean {
    return Boolean(this.opts.stateDir) && this.nativeImportProtocolQualified
  }

  validateContextTransfer(request: ContextTransferRequest): void {
    if (!this.opts.stateDir) {
      throw new BackendError('OpenCode native context import requires the retained host executor state directory', 'capability_denied')
    }
    const profile = validateOpenCodeContextTransfer(request)
    const req = opencodeTransferChatRequest(request)
    const variant = nativeReasoningControl('opencode', resolveRequestedReasoningEffort(req, null), opencodeModelSpec(req.model) ?? undefined)
    profileExecutionIdentity(req, null, 'opencode', variant)
    assertWorkspacePlanSupported(materializeProfile(withResolvedResources(profile), 'opencode', { skip: ['mcp'], binds: [] }))
  }

  async prepareContextTransfer(
    request: ContextTransferRequest,
    _environmentId: string,
    signal: AbortSignal,
  ): Promise<PreparedContextTransfer> {
    this.validateContextTransfer(request)
    const installed = qualifiedOpenCodeVersion(this.installedVersion)
    if (!this.contextTransferAvailable() || !installed || !this.opts.stateDir) {
      throw new BackendError(
        `installed OpenCode native import protocol has not been qualified (installed: ${this.installedVersion ?? 'unknown'}; qualified: ${[...OPENCODE_NATIVE_IMPORT_VERSIONS].join(', ')})`,
        'capability_denied',
      )
    }
    const req = opencodeTransferChatRequest(request)
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd)
    const variant = nativeReasoningControl('opencode', resolveRequestedReasoningEffort(req, null), opencodeModelSpec(req.model) ?? undefined)
    const provisioned = provisionProfileWorkspace(req, null, 'opencode', cwd, profileExecutionIdentity(req, null, 'opencode', variant))
    try {
      signal.throwIfAborted()
      return new OpencodeContextTransfer({
        bin: this.opts.bin,
        spawner: this.spawner,
        cwd: cwd ?? process.cwd(),
        request,
        version: installed,
        stateDir: this.opts.stateDir,
        receipt: provisioned.receipt,
        release: () => { provisioned.cleanup?.() },
      })
    } catch (error) {
      provisioned.cleanup?.()
      throw error
    }
  }

  nativeCapabilities() {
    return opencodeNativeCapabilities()
  }

  /** Stops the servers no turn or session claimed. */
  async close(): Promise<void> {
    this.closed = true
    await Promise.all([this.standbys.close(), this.sessionServers.close(), this.plugins.close()])
  }

  /**
   * One retained `opencode serve` (opencode-native-session.ts); a steer is opencode's own mid-turn input. A new
   * session whose launch matches a server started before it (`prestartSession`) takes that server, so its first
   * prompt does not wait for OpenCode to start and load.
   */
  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal,
    capture?: import('./types.js').RetainedLaunchCapture): Promise<NativeSession> {
    const launch = this.newSessionLaunch(req, session)
    const prestarted = launch === undefined ? undefined : await this.claimSessionServer(launch, req, signal)
    // The version the health probe read: /v1/models and a retained session's capabilities probe before a turn.
    const native = prestarted ?? await startOpencodeNativeSession({ bin: this.opts.bin, spawner: this.spawner,
      jailEnv: this.opts.jailEnv, version: this.installedVersion, stateDir: this.opts.stateDir, capture }, req, session, signal)
    if (launch !== undefined) {
      // A caller that opened one session of this launch opens the next one the same way (Braid opens one per task).
      // Started now, after this session's server has opened OpenCode's database, the next session's server is
      // ready by then; and a client that lists the models again (Braid, at every launch) starts it again.
      try {
        // The server starts with no session to read a cwd from.
        const next = opencodeSessionLaunchRequest({ ...req, cwd: req.cwd ?? session?.cwd ?? undefined })
        this.sessionLaunches.delete(launch)
        this.sessionLaunches.set(launch, next)
        while (this.sessionLaunches.size > REMEMBERED_SESSION_LAUNCHES) this.sessionLaunches.delete(this.sessionLaunches.keys().next().value as string)
        setTimeout(() => {
          try { this.prestartSession(next) } catch { /* the next session starts its own server */ }
        }, NEXT_SESSION_SERVER_DELAY_MS).unref()
      } catch {
        // The next session starts its own server.
      }
    }
    return native
  }

  /**
   * Start the servers the next new sessions of the launches seen last will run on, unless they are running: the
   * Bridge calls this when a client lists the models, which Braid does at every launch, seconds before its first
   * session. A server that stopped unclaimed after `OPENCODE_STANDBY_TTL_MS` starts again only on such a request.
   */
  expectSessions(): void {
    for (const req of this.sessionLaunches.values()) {
      try { this.prestartSession(req) } catch { /* the next session starts its own server */ }
    }
  }

  /**
   * Start the server the next new retained session of this launch will run on, before that session exists. A caller
   * creates its session only with its first prompt (Braid does, at the first send), so a server started then makes
   * that prompt wait for OpenCode to start, load its instance and catalog, and create its session: 1.15 to 1.3 s to
   * the model on the Sandbox gate host, against 23 to 41 ms on a running server (sandbox-938af1fa9f978674d38d09a52f4207f0).
   * `req` is a request of that launch, the first turn of an earlier session of it; only the fields that shape the
   * server are kept (`opencodeSessionLaunchRequest`). The server holds no executor slot while it waits, stops
   * unclaimed after `OPENCODE_STANDBY_TTL_MS`, and is never shared: one session claims it. Never throws: a server
   * that does not start leaves the session to start its own.
   */
  private prestartSession(req: ChatRequest): void {
    const version = this.installedVersion
    if (this.closed || version === undefined || this.spawner !== scopedHostSpawner || !opencodeStandbyEnabled()) return
    let copy: ChatRequest
    try {
      // It takes a free executor slot or none, so it never queues ahead of a turn, and gives it back once spawned.
      copy = { ...opencodeSessionLaunchRequest(req), acquireDeadlineMs: 1 }
      if (hostRequestJail(copy, 'opencode', this.opts.jailEnv ?? process.env)) return
    } catch {
      return
    }
    const launch = opencodeSessionLaunchKey(this.opts.bin, copy, resolveSpawnerCwd(this.spawner, copy.cwd))
    if (launch === undefined || this.sessionServers.has(launch) || freeRunnerSlots() < 1) return
    // Outside any run's capture: the server outlives the request that asked for it (see `standbyStarter`).
    this.sessionServers.arm(launch, (signal) => outsideRunCapture(async () => await startOpencodeNativeSession({
      bin: this.opts.bin, spawner: this.spawner, jailEnv: this.opts.jailEnv, version, prestart: true,
    }, copy, null, signal)))
  }

  /**
   * The launch digest of a new session's first turn (`opencodeSessionLaunchKey`), or undefined when the session
   * resumes a native session, runs in a jail, or carries anything issued to it alone.
   */
  private newSessionLaunch(req: ChatRequest, session: SessionRecord | null): string | undefined {
    if (session === null || session.internalId || req.session_id !== session.externalId) return undefined
    if (opencodeDelegatesWithDenials(opencodeProfileDenies(resolveAgentProfile(req, session)))) return undefined
    if (this.spawner !== scopedHostSpawner || !opencodeStandbyEnabled()) return undefined
    try {
      if (req.jailSpec ?? hostRequestJail(req, 'opencode', this.opts.jailEnv ?? process.env)) return undefined
    } catch {
      return undefined
    }
    return opencodeSessionLaunchKey(this.opts.bin, { ...req, jailSpec: null }, resolveSpawnerCwd(this.spawner, req.cwd ?? session.cwd ?? undefined))
  }

  /**
   * The server started for this new session's launch, made ready for its first turn: it takes the executor slot the
   * session's own server would take (waiting its deadline and refused as a spawn is) and opens its OpenCode session.
   * Undefined when the session resumes a native session, or its launch differs in anything that shapes the server.
   */
  private async claimSessionServer(launch: string, req: ChatRequest, signal?: AbortSignal): Promise<OpencodeStandbySession | undefined> {
    const stop = signal ?? new AbortController().signal
    const server = await this.sessionServers.claim(launch, stop)
    if (!server) return undefined
    try {
      await server.executorSlot?.resume(req.acquireDeadlineMs, signal)
      await server.openSession()
    } catch (error) {
      await server.close().catch(() => {})
      if (stop.aborted || error instanceof ExecutorSaturatedError) throw error
      return undefined
    }
    // The profile this server was started with, which is this request's own: the launch digests agree.
    if (server.receipt) req.profile_materialization_receipt = server.receipt
    return server
  }

  /** One turn; it continues once in the same native session when its runner dies (see `chatContinuing`). */
  chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    return chatContinuing(this, req, session, signal)
  }

  /** One runner process; `session.internalId` resumes with `opencode run -s <id>`. */
  async *runRunner(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
    watch: RunnerWatch,
  ): AsyncIterable<ChatDelta> {
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)
    assertModeSupported(this.name, req.mode ?? 'byob', ['byob'],
      'opencode hosted-safe requires a verified per-provider tool-disable flag path')

    const profile = resolveAgentProfile(req, session)
    const profileForControls = profile as {
      permissions?: Record<string, unknown>
      tools?: Record<string, boolean>
      model?: AgentProfileModelHints
    } | null
    const outputCap = resolveOpencodeOutputTokenCap(req, profileForControls)
    const outputTokenFlag = opencodeOutputTokenFlag(outputCap, profileForControls)

    // OpenCode's --format json frames runner events. The answer format belongs to this turn,
    // whether the prompt goes to stdin, a waiting server or a resumed session.
    const task = this.flattenPrompt(resolvePromptMessages(req, session, 'opencode'))
    const prompt = wantsJsonObject(req) ? `${JSON_MODE_DIRECTIVE}\n\n${task}` : task
    const model = opencodeModelSpec(req.model)

    // Reject unsupported profile plans before writing a request-scoped
    // opencode.json that may contain MCP credentials.
    const variant = nativeReasoningControl(
      'opencode',
      resolveRequestedReasoningEffort(req, session),
      model ?? undefined,
    )
    // A stateless turn sends its prompt to the server a turn of the same launch started for it, and starts the next
    // turn's server. Only the real host runner: a test's spawner answers as `opencode run`, not as a server.
    const launch = this.spawner === scopedHostSpawner && opencodeStandbyEnabled()
      ? opencodeStandbyKey(req, cwd, session !== null, outputTokenFlag) : undefined
    // A waiting server holds no executor slot (opencode-native-start.ts parks it). Once every slot is taken the
    // waiting servers stop all the same, so a busy host does not also keep idle OpenCode processes: this turn may
    // still use the server that waited for it.
    const free = freeRunnerSlots()
    const standby = launch === undefined ? undefined : await this.standbys.claim(launch, signal)
    if (free < 1) void this.standbys.close()
    const claimed = standby !== undefined && await this.readyStandby(standby, req, signal)
    // The next turn's server, which needs an executor slot of its own. A turn on a server starts it at once. A turn on
    // its own `opencode run` starts it once that runner has printed its first event: two OpenCode processes opening
    // a new database together can fail with "database is locked" (Sandbox gate sandbox-c9085d0ce9b085a4e270f225951c8ebd).
    let armNext = launch === undefined ? undefined : this.standbyStarter(launch, req, outputCap, outputTokenFlag)
    if (standby !== undefined && claimed) {
      if (free >= 1) armNext?.()
      yield* this.runStandbyTurn(standby, req, prompt, cwd, outputCap, outputTokenFlag, signal, watch)
      return
    }

    const provisioned = provisionProfileWorkspace(
      req,
      session,
      'opencode',
      cwd,
      profileExecutionIdentity(req, session, 'opencode', variant),
    )
    try {
      installSignals(provisioned.env.OPENCODE_CONFIG_DIR)
    } catch (error) {
      provisioned.cleanup?.()
      throw error
    }

    // A capped turn loads the output-budget plugin. Profiled turns already own
    // a private config directory; a plain turn gets one that holds only this
    // file, so the operator's own global config still loads unchanged.
    let capConfigCleanup: (() => void) | undefined
    let plainCapConfigDir: string | undefined
    if (outputCap) {
      const dir = provisioned.env.OPENCODE_CONFIG_DIR
      try {
        if (dir !== undefined) {
          installOutputCapPlugin(dir, outputCap.cap)
        } else {
          const root = createPrivateTemporaryRoot(tmpdir(), '.cli-bridge-opencode-cap-')
          registerJailWritable(req.jailSpec, root.path)
          plainCapConfigDir = join(root.path, 'opencode')
          capConfigCleanup = root.cleanup
          installOutputCapPlugin(plainCapConfigDir, outputCap.cap)
        }
      } catch (error) {
        capConfigCleanup?.()
        provisioned.cleanup?.()
        throw error
      }
    }

    // Materialize the one selected MCP source into a temporary OpenCode config.
    // opencode-cli has no per-invocation `--mcp-config-file` flag —
    // config layering is the only inline injection point. We set
    // OPENCODE_CONFIG to the temp file path; opencode loads it on top
    // of the user's global config (verified: a non-existent
    // OPENCODE_CONFIG path is logged + skipped, and a valid one
    // contributes mcp servers to the tool registry).
    //
    // Cleanup runs in the outer finally so the temp dir doesn't leak
    // when the subprocess crashes.
    //
    // The provisioning above owns a second request-scoped directory, the private
    // opencode config directory, so both releases are paired at every exit.
    let mcpMaterialized: ReturnType<typeof materializeMcpServersForOpencode>
    try {
      mcpMaterialized = materializeMcpServersForOpencode(
        resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true }),
        profileForControls?.permissions,
        profileForControls?.tools,
      )
    } catch (error) {
      provisioned.cleanup?.()
      throw error
    }
    // Under an fs-jail the fresh tmpfs over /tmp hides this host-/tmp config;
    // expose its dir read-only so the confined opencode can still read it.
    if (mcpMaterialized) registerJailReadable(req.jailSpec, dirname(mcpMaterialized.configPath))

    // opencode installs itself under $HOME, and an fs-jail deliberately hides /home. The generic
    // derivation in `toolchainReadPaths` reaches the install root only when the on-PATH entry
    // realpaths INTO it; an operator whose `opencode` is a wrapper script elsewhere realpaths to
    // the wrapper's own directory, and the jailed run then exits 127 on a binary that exists:
    //   timeout: failed to run command '/home/<user>/.opencode/bin/opencode': No such file or directory
    // The install root is a fixed property of this harness, so this backend declares it rather
    // than leaving every operator to discover BRIDGE_JAIL_RO_PATHS from a 127.
    registerJailReadable(req.jailSpec, opencodeInstallDir())

    // Pipe the prompt via stdin instead of stuffing it into argv. Linux
    // enforces MAX_ARG_STRLEN = PAGE_SIZE × 32 = 128 KiB per argv arg
    // on x86_64, so any caller passing a long system prompt or
    // multi-turn history would spawn-fail with E2BIG (errno -7) and
    // surface as an opaque "opencode upstream failure" — the bug is
    // invisible until a >100 KiB prompt arrives. `opencode run` with
    // no positional message reads stdin as the literal message text,
    // which lifts the limit entirely (fd payloads aren't accounted to
    // the argv+envp stack page budget). Mirrors the kimi/claude
    // stream-json stdin path, but opencode's stdin schema is raw bytes,
    // not NDJSON — see writeStdinPayload's 'raw' format.
    // `--thinking` is off by default for a non-interactive `run`, and without it opencode's JSON
    // printer skips every reasoning part (run.ts: `part.type === "reasoning" && ... && thinking`).
    // Measured 2026-09-15: two Runtime roots crossed this wire with 0 reasoning bytes against
    // 33k-41k in opencode's own store (cli-bridge#227).
    const args: string[] = ['run', '--format', 'json', '--thinking']
    if (model) args.push('-m', model)
    if (variant) args.push('--variant', variant)
    if (session?.internalId) args.push('-s', session.internalId)
    // A capped turn names its own title so opencode generates none. Title
    // generation is an extra model call in the same process: it carries the
    // cap on the wire, but `run` prints no step receipt for it, so its billed
    // output would sit outside every usage record the bridge can observe.
    if (outputCap) args.push('--title', CAPPED_TURN_TITLE)

    let spawned: Awaited<ReturnType<Spawner>>
    let codingPlan: Awaited<ReturnType<typeof openCodeCodingPlanLaunch>>
    try {
      if (req.toolChoice === 'none') {
        args.push('--agent', overlayOpencodeTextOnlyToolSurface(provisioned.env, provisioned.opencodePrimaryAgentFile))
      }
      args.push(...provisioned.flags)
      const envPassthroughKeys = OPENCODE_ENV_PASSTHROUGH_KEYS
      const database = opencodeDatabaseEnv(req, session)
      // A record-only resume can recover a bound store. A one-shot interruption
      // instead synthesizes a record with only the native id and must keep its default store.
      const sessionId = database.OPENCODE_DB ? opencodeSessionId(req, session) : req.session_id
      const childEnv = {
        ...opencodePlanParentEnv(req, model),
        OPENCODE_RUN_TIMEOUT_SECONDS: String(Math.ceil((req.execution?.timeoutMs ?? this.defaultExecutionTimeoutMs) / 1000)),
        // The same store the native import wrote: wrapper series id, and XDG when this host retains state.
        ...(sessionId ? opencodeSeriesStoreEnv(sessionId, this.opts.stateDir) : {}),
        ...provisioned.env,
        ...database,
        ...(mcpMaterialized ? { OPENCODE_CONFIG: mcpMaterialized.configPath } : {}),
        ...opencodeOutputTokenEnv(outputTokenFlag),
        ...(plainCapConfigDir !== undefined ? { OPENCODE_CONFIG_DIR: plainCapConfigDir } : {}),
      }
      pinProtectedOpenCodeTurn(req, model, childEnv)
      await admitNativeSubscription(req, { env: childEnv, args, envPassthroughKeys, flags: provisioned.flags,
        cwd: cwd ?? process.cwd(), model: req.model, executor: this.spawner.executionEnvironment })
      codingPlan = await openCodeCodingPlanLaunch(req, model, childEnv)
      // The version the health probe read; before any probe it is unknown, and OpenCode installs as it always has.
      await prepareOpencodePluginPackage(this.installedVersion, codingPlan?.env ?? childEnv)
      spawned = await this.spawner(this.opts.bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        nativeStore: 'opencode',
        // Preserve the operator's existing proxy and trust roots. Keep the host
        // sanitizer in force; these names are not request-controlled.
        envPassthroughKeys,
        cwd,
        env: codingPlan?.env ?? childEnv,
        ...(sessionId ? { sessionId } : {}),
        ...(req.jailSpec ? { jail: codingPlan?.jail ?? req.jailSpec } : {}),
        ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
        ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
        ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
      })
    } catch (error) {
      await codingPlan?.close()
      capConfigCleanup?.()
      mcpMaterialized?.cleanup()
      provisioned.cleanup?.()
      throw error
    }
    const child = spawned.child
    const releaseSpawner = spawned.release

    // The spawner registers a synchronous 'error' listener to prevent
    // uncaught exceptions on spawn ENOENT/EACCES; we both attach our
    // own listener (for races where the spawner doesn't expose
    // spawnError) and consult spawned.spawnError() after first I/O for
    // the captured event.
    let spawnErrorMessage = ''
    child.on('error', (err) => { spawnErrorMessage = err.message })
    const earlySpawnError = spawned.spawnError?.()
    if (earlySpawnError) spawnErrorMessage = earlySpawnError.message

    // Ask the executor to stop what it owns. Host execution kills the cgroup
    // or the subreaper descendants the bridge created, so a tool that left
    // the process group dies too.
    // Docker execution recycles the exclusive container slot because killing
    // the local `docker exec` client does not stop OpenCode inside it.
    const onAbort = (): void => { void terminateSpawned(spawned) }
    signal.addEventListener('abort', onAbort, { once: true })
    // The spawner await above is exactly the window an early cancel can land
    // in: the listener installed after it never fires for an already-aborted
    // signal, leaving the child alive until the iterator closes. Bind the
    // already-aborted case the moment the listener is in place (#136).
    if (signal.aborted) onAbort()

    try {
      if (child.pid !== undefined) {
        watch.pid = child.pid
        yield {
          ...runnerDelta(this.name, child.pid, spawned, req.mode ?? 'byob', cwd, req),
          ...(spawned.effectiveNativeStore && { effective_native_store: spawned.effectiveNativeStore }),
        }
      }
      const stderr = new BoundedDiagnosticBuffer()
      child.stderr?.on('data', (b) => { stderr.append(b) })
      if (spawnErrorMessage) {
        throw new BackendError(`opencode spawn failed: ${spawnErrorMessage}`, 'upstream')
      }
      if (!child.stdout) {
        throw new BackendError('opencode subprocess has no stdout pipe', 'upstream')
      }
      if (!child.stdin) {
        throw new BackendError('opencode subprocess has no stdin pipe', 'upstream')
      }

      // Pipe the composed prompt as raw stdin bytes. opencode reads
      // stdin to EOF as the literal message when no positional argv
      // is supplied to `run`. See writeStdinPayload comments for the
      // EPIPE / backpressure contract.
      const stdinResult = await writeStdinPayload(
        child.stdin,
        [{ role: 'user', content: prompt }],
        { format: 'raw' },
      )
      if (!stdinResult.ok) {
        throw new BackendError(`opencode stdin write failed: ${stdinResult.error}`, 'upstream')
      }
      const reader = new OpencodeTurnReader(watch, outputCap, outputTokenFlag)
      const progressIntervalMs = Math.max(10, Number(process.env.OPENCODE_PROGRESS_MS ?? 30_000))

      for await (const next of readProcessLines({ child, stdout: child.stdout, progressIntervalMs })) {
        if (next.kind === 'progress') {
          // Subprocess liveness signal — opencode has emitted no stdout
          // for `progressIntervalMs`. Yield as keepalive so the SSE
          // writer renders a numbered keepalive frame that keeps the socket alive
          // without injecting a fake OpenAI tool_call into the response.
          // See ChatDelta.keepalive (backends/types.ts) for the contract.
          yield {
            keepalive: { source: 'opencode', elapsedMs: next.elapsedMs },
          }
          continue
        }

        const line = next.line
        if (!line.trim()) continue
        let ev: Record<string, unknown>
        try { ev = JSON.parse(line) as Record<string, unknown> } catch { continue }
        if (armNext) {
          const start = armNext
          armNext = undefined
          if (freeRunnerSlots() >= 1) start()
        }

        if (yield* reader.read(ev)) return
      }

      const closed = await waitForHarnessExit(spawned)
      // A signal the bridge did not send, before the turn's last step finished: the runner was killed.
      // A wrapper that does not exec opencode (opencode-isolated runs it under `timeout`) reports that as exit 128+n.
      const killed = closed.signal ?? (closed.code !== null && closed.code > 128 ? `exit ${closed.code}` : null)
      if (!reader.sawTerminal && killed) watch.exit = killed
      // Each step's usage already went out as its own model call; a run that printed no step receipts reports its total.
      if (!reader.sawStepUsage && reader.fallbackUsage) {
        yield { usage: reader.fallbackUsage }
      }

      if (signal.aborted) {
        yield { finish_reason: 'error', internal_session_id: reader.internalSessionId }
        return
      }
      // Ended through the delta envelope, not a throw, so the provider's status reaches the caller.
      const failed = reader.failedOutcome()
      if (failed) { yield failed; return }
      await assertSuccessfulHarnessExit(spawned, 'opencode', () => stderr.render())
      if (!reader.emittedContent && !reader.emittedToolCall) {
        throw new BackendError(`opencode produced no stream output: ${stderr.render(300)}`, 'upstream')
      }
      yield {
        // A provider that stopped the completion at the cap ends the turn truncated,
        // whatever tool calls completed earlier in it.
        finish_reason: reader.sawNativeLength ? 'length' : reader.emittedToolCall ? 'tool_calls' : 'stop',
        internal_session_id: reader.internalSessionId,
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      // A terminal response and slot reuse both wait for executor-owned
      // termination. In Docker mode this includes the in-container process,
      // not merely the local attach client. A continuation needs proof the whole
      // tree is gone: a scope that cgroup.kill emptied.
      watch.drained = (await terminateSpawned(spawned)) === 'stopped' && spawned.scope !== undefined
      releaseSpawner()
      await codingPlan?.close()
      mcpMaterialized?.cleanup()
      capConfigCleanup?.()
      // Only after the process is gone: opencode rereads its config directory
      // on every model request, so removing it earlier would strip a running
      // turn's instructions.
      provisioned.cleanup?.()
    }
  }

  /**
   * What starts the server the next turn of this launch will claim, from a copy of the request with no prompt. It
   * gets what `runRunner` gives a fresh `opencode run`: the signals plugin, the output-cap plugin and flag, the run
   * timeout, and (in `startOpencodeNativeSession`) its own private config directory, MCP config and plugin package.
   */
  private standbyStarter(launch: string, req: ChatRequest, outputCap: OpencodeOutputTokenCap | null,
    outputTokenFlag: number | undefined): (() => void) | undefined {
    // Before the health probe has read OpenCode's version its plugin package may not be installed, and a server
    // would wait on OpenCode's own install of it (opencode-plugin-deps.ts).
    const version = this.installedVersion
    if (version === undefined) return undefined
    const timeoutSeconds = String(Math.ceil((req.execution?.timeoutMs ?? this.defaultExecutionTimeoutMs) / 1000))
    // Copied now, before this turn's own launch writes to the request. It takes a free executor slot or none: it
    // never queues ahead of a turn.
    const copy: ChatRequest = { ...opencodeStandbyRequest(req), acquireDeadlineMs: 1 }
    // The server outlives this turn, so it is not this turn's process: started inside the turn's run capture, the
    // turn's answer waited until the unclaimed server was stopped (300 s, Sandbox gate
    // sandbox-d19ecba13f3aa62ccdaeedde377a50ce). The turn that claims it publishes it as its runner.
    return () => this.standbys.arm(launch, (signal) => outsideRunCapture(async () => await new Promise<void>((resolve) => setImmediate(resolve)).then(() => startOpencodeNativeSession({
      bin: this.opts.bin,
      spawner: this.spawner,
      jailEnv: this.opts.jailEnv,
      version,
      standby: {
        env: {
          OPENCODE_RUN_TIMEOUT_SECONDS: timeoutSeconds,
          ...opencodeOutputTokenEnv(outputTokenFlag),
        },
        prepareConfigDir: (configDir) => {
          installSignals(configDir)
          if (outputCap && configDir !== undefined) installOutputCapPlugin(configDir, outputCap.cap)
        },
      },
    }, copy, null, signal))))
  }

  /**
   * Make a claimed server this turn's runner, or stop it and answer false so the turn starts `opencode run`. The turn
   * first takes the executor slot `opencode run` would take (the server waited without one): it waits its deadline
   * and is refused as a spawn is, and it never shares a slot with another turn. A server that stopped while it waited
   * cannot take a slot or open a session.
   */
  private async readyStandby(standby: OpencodeStandbySession, req: ChatRequest, signal: AbortSignal): Promise<boolean> {
    try {
      await standby.executorSlot?.resume(req.acquireDeadlineMs, signal)
    } catch (error) {
      await standby.close().catch(() => {})
      if (signal.aborted || error instanceof ExecutorSaturatedError) throw error
      return false
    }
    return await standby.openSession().then(() => true, async () => await standby.close().then(() => false, () => false))
  }

  /**
   * One stateless turn on the server started for it. The server is this turn's own runner: it is recorded, read,
   * cancelled and stopped as `opencode run` is, and its events pass through the same reader.
   */
  private async *runStandbyTurn(
    standby: OpencodeStandbySession,
    req: ChatRequest,
    prompt: string,
    cwd: string | undefined,
    outputCap: OpencodeOutputTokenCap | null,
    outputTokenFlag: number | undefined,
    signal: AbortSignal,
    watch: RunnerWatch,
  ): AsyncIterable<ChatDelta> {
    const reader = new OpencodeTurnReader(watch, outputCap, outputTokenFlag)
    const sessionID = standby.providerSessionId()
    try {
      // The receipt of the profile this server was started with, which is this request's own.
      if (standby.receipt) req.profile_materialization_receipt = standby.receipt
      if (standby.runner.pid !== undefined) {
        watch.pid = standby.runner.pid
        yield runnerDelta(this.name, standby.runner.pid, standby.runner, req.mode ?? 'byob', cwd, req)
      }
      if (sessionID) {
        reader.internalSessionId = sessionID
        watch.nativeSessionId = sessionID
        yield { internal_session_id: sessionID }
      }
      const progressIntervalMs = Math.max(10, Number(process.env.OPENCODE_PROGRESS_MS ?? 30_000))
      const shapes = standbyRunEvents()
      try {
        for await (const next of quietProgress(standby.turn(prompt, signal, req.toolChoice) as AsyncIterable<Record<string, unknown>>, progressIntervalMs)) {
          if ('elapsedMs' in next) {
            yield { keepalive: { source: 'opencode', elapsedMs: next.elapsedMs } }
            continue
          }
          const event = next.event
          if (event.type === OPENCODE_TURN_SETTLED) break
          // `opencode run` answers a permission request with a refusal; so does this turn.
          const asked = (event.properties as { id?: unknown } | undefined)?.id
          if (event.type === 'permission.asked' && typeof asked === 'string') {
            await standby.respondToNativeInteraction(asked, { value: 'reject' }).catch(() => {})
            continue
          }
          for (const ev of shapes(event)) if (yield* reader.read(ev)) return
        }
      } catch (error) {
        if (!signal.aborted) {
          // A server that died before the turn's last step is an interrupted runner, as an `opencode run` killed
          // mid-turn is: what it showed goes on `watch`, and `chatContinuing` continues the turn once in the same
          // OpenCode session (`opencode run -s`, which reads the store this server wrote) when it ended by a signal
          // and its scope was proven empty.
          if (standby.isClosed() && !reader.sawTerminal) {
            watch.drained = await standby.close().then(() => true, () => false) && standby.runner.scope !== undefined
            const killed = await standby.killedBy(STANDBY_EXIT_WAIT_MS)
            if (killed) watch.exit = killed
          }
          throw error instanceof BackendError ? error : new BackendError(
            `opencode server stopped during the turn: ${error instanceof Error ? error.message : String(error)}`, 'upstream', error)
        }
      }
      // Each step's usage already went out as its own model call; a turn with no step receipt reports its total.
      if (!reader.sawStepUsage && reader.fallbackUsage) yield { usage: reader.fallbackUsage }
      if (signal.aborted) {
        yield { finish_reason: 'error', internal_session_id: reader.internalSessionId }
        return
      }
      const failed = reader.failedOutcome()
      if (failed) { yield failed; return }
      if (!reader.emittedContent && !reader.emittedToolCall) throw new BackendError('opencode produced no stream output', 'upstream')
      yield {
        finish_reason: reader.sawNativeLength ? 'length' : reader.emittedToolCall ? 'tool_calls' : 'stop',
        internal_session_id: reader.internalSessionId,
      }
    } finally {
      // Stops the process, then removes its private config directory and MCP config and frees its executor slot.
      await standby.close().catch(() => {})
    }
  }

  private flattenPrompt(messages: ChatRequest['messages']): string {
    if (messages.length === 1) return contentToText(messages[0]?.content ?? '')
    return messages.map((m) => `[${m.role}] ${contentToText(m.content)}`).join('\n\n')
  }

}

/** Runner slots free for work no caller is waiting on: none while a turn queues for one. */
function freeRunnerSlots(): number {
  const scoped = scopedHostExecutorSnapshot()
  const host = hostExecutorSnapshot()
  if (scoped.queued > 0 || host.queued > 0) return 0
  return Math.min(scoped.max - scoped.in_flight, scoped.bulk_max - scoped.bulk_in_flight,
    host.max === 0 ? Number.POSITIVE_INFINITY : host.max - host.in_flight)
}

/**
 * A standby server's event as the lines `opencode run --format json --thinking` prints for it (opencode 1.19.6,
 * cli/cmd/run.ts): a finished text or reasoning part, a finished tool part, each step's start and receipt, and a
 * session error. The signals plugin prints to the server's stdout, which carries no order against this stream, so
 * its three lines are made here from the same bus events the plugin reads. A user message's parts are not output.
 */
function standbyRunEvents(): (event: Record<string, unknown>) => Record<string, unknown>[] {
  const userMessages = new Set<string>()
  const printed = new Set<string>()
  const once = (key: string): boolean => !printed.has(key) && printed.add(key).has(key)
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  return (event) => {
    const props = record(event.properties) ?? {}
    if (event.type === 'message.updated') {
      const info = record(props.info)
      if (info?.role === 'user' && typeof info.id === 'string') userMessages.add(info.id)
      if (info?.role !== 'assistant' || info.error) return []
      return [{ type: OPENCODE_MODEL_SIGNAL, sessionID: info.sessionID, messageID: info.id, providerID: info.providerID, modelID: info.modelID }]
    }
    if (event.type === 'session.status') {
      const status = record(props.status)
      if (status?.type !== 'retry') return []
      return [{ type: RETRY_SIGNAL_TYPE, sessionID: props.sessionID, attempt: status.attempt, message: status.message, next: status.next, timestamp: Date.now() }]
    }
    if (event.type === 'session.error') {
      return props.error ? [{ type: 'error', timestamp: Date.now(), sessionID: props.sessionID, error: props.error }] : []
    }
    const part = record(props.part)
    if (event.type !== 'message.part.updated' || !part || typeof part.id !== 'string') return []
    if (typeof part.messageID === 'string' && userMessages.has(part.messageID)) return []
    const line = (type: string): Record<string, unknown> => ({ type, timestamp: Date.now(), sessionID: part.sessionID, part })
    if (part.type === 'tool') {
      const state = record(part.state)
      const lines: Record<string, unknown>[] = []
      if (state?.status === 'running' && once(`start ${part.id}`)) {
        lines.push({ type: TOOL_START_SIGNAL_TYPE, partSession: part.sessionID, timestamp: Date.now(),
          part: { type: 'tool', id: part.id, callID: part.callID, tool: part.tool, state: { status: 'running', input: state.input } } })
      }
      if ((state?.status === 'completed' || state?.status === 'error') && once(`tool ${part.id}`)) lines.push(line('tool_use'))
      return lines
    }
    if (part.type === 'step-start') return once(`step ${part.id}`) ? [line('step_start')] : []
    if (part.type === 'step-finish') return once(`step ${part.id}`) ? [line('step_finish')] : []
    if ((part.type === 'text' || part.type === 'reasoning') && record(part.time)?.end !== undefined) {
      return once(`text ${part.id}`) ? [line(part.type)] : []
    }
    return []
  }
}

/** A source's items, with a mark each time it has been quiet for `intervalMs`, as `readProcessLines` marks stdout. */
async function* quietProgress<T>(source: AsyncIterable<T>, intervalMs: number): AsyncGenerator<{ event: T } | { elapsedMs: number }> {
  const iterator = source[Symbol.asyncIterator]()
  let quietSince = Date.now()
  let pending = iterator.next()
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const quiet = new Promise<'quiet'>((resolve) => { timer = setTimeout(() => resolve('quiet'), intervalMs) })
      const next = await Promise.race([pending, quiet])
      clearTimeout(timer)
      if (next === 'quiet') {
        yield { elapsedMs: Date.now() - quietSince }
        continue
      }
      if (next.done) return
      quietSince = Date.now()
      pending = iterator.next()
      yield { event: next.value }
    }
  } finally {
    // The source ends when its server closes; a read still waiting then settles on its own.
    pending.catch(() => {})
    void iterator.return?.().catch(() => {})
  }
}

/**
 * One turn's reading of the runner's events. `opencode run --format json` prints them on stdout; a standby server
 * (opencode-standby.ts) sends the same parts on its event stream, and `standbyRunEvents` gives them these shapes.
 */
class OpencodeTurnReader {
  internalSessionId: string | undefined
  sawError: BackendFailureReason | null = null
  emittedContent = false
  emittedToolCall = false
  /** The turn ended because the provider stopped a completion at the output cap. */
  sawNativeLength = false
  /** Steps yield their own usage as they finish; a non-step usage event is the fallback only for a stream with no step receipt. */
  sawStepUsage = false
  sawTerminal = false
  fallbackUsage: UsageReceipt | undefined
  private readonly modelObservations = new OpencodeModelObservations()
  /** Calls already reported at their start, so their finished part carries only the outcome. */
  private readonly startedTools = new Set<string>()
  private toolSession: string | null = null
  private billedOutputTokens = 0
  /** The turn's last step receipt so far: why it ended, what it spent, and whether it wrote answer text or called a tool. */
  private lastStep: { reason: unknown; tokens: unknown; wrote: boolean } | undefined
  /** The current step wrote answer text or called a tool. */
  private stepWrote = false

  constructor(
    private readonly watch: RunnerWatch,
    private readonly outputCap: OpencodeOutputTokenCap | null,
    /** The per-call cap the runner was started with (`opencodeOutputTokenFlag`), for the output-cap failure. */
    private readonly outputTokenFlag: number | undefined,
  ) {}

  /**
   * The delta that ends a turn the runner reported failed, or null: the error it reported, else the output cap when
   * the turn's last model call stopped there before it wrote answer text or called a tool, whatever earlier calls did.
   * A last call that wrote part of an answer first still ends `length`.
   */
  failedOutcome(): ChatDelta | null {
    const capped = this.lastStep?.reason === 'length' && !this.lastStep.wrote
      ? { message: opencodeOutputCapMessage(this.outputTokenFlag, this.lastStep.tokens), type: OUTPUT_CAP_FAILURE }
      : null
    const failure = this.sawError ?? capped
    return failure ? { ...terminalOutcome('opencode', failure, this.emittedToolCall), internal_session_id: this.internalSessionId } : null
  }

  /** One event's deltas. Returns true when the turn ends at this event; the caller then stops the runner. */
  *read(ev: Record<string, unknown>): Generator<ChatDelta, boolean> {
    const type = String(ev.type ?? '')
    if (type === OPENCODE_MODEL_SIGNAL) {
      // The plugin sees all sessions. It cannot select the session this run owns.
      const model = this.modelObservations.observe(ev, this.internalSessionId)
      if (model) yield { provider_models: [model] }
      return false
    }

    // opencode emits a mix of event types. Session id comes early
    // on a session.created / session.started event, or as a top
    // level session field on many events.
    const sessId = pickSessionId(ev)
    if (sessId && !this.internalSessionId) {
      this.internalSessionId = sessId
      this.watch.nativeSessionId = sessId
      yield { internal_session_id: this.internalSessionId }
    }

    if (type === RETRY_SIGNAL_TYPE) {
      const refusal = longRetryWait(ev)
      if (refusal === null) return false
      // The process is still asleep in its retry; the caller's `finally` stops it.
      yield { ...terminalOutcome('opencode', refusal, this.emittedToolCall), internal_session_id: this.internalSessionId }
      return true
    }
    if (type === TOOL_START_SIGNAL_TYPE) {
      // The plugin sees every session's parts; `run` prints only its own session's, so a
      // subagent's tool would open a call that no finished part ever closes. The first start
      // can precede `run`'s first event, and it is the run's own: a subagent's tool starts
      // only inside a root tool that started before it.
      this.toolSession ??= this.internalSessionId ?? (typeof ev.partSession === 'string' ? ev.partSession : null)
      if (ev.partSession !== this.toolSession) return false
      const started = extractToolUse(ev)
      if (started && !this.startedTools.has(started.id)) {
        this.startedTools.add(started.id)
        this.watch.openTools.set(started.id, started.name)
        yield { tool_calls: [started] }
        this.emittedToolCall = true
        this.stepWrote = true
      }
      return false
    }
    // Every step ends on a receipt; the turn's last one gives a reason other than `tool-calls`.
    let stepReason: unknown
    if (isStepReceipt(ev)) {
      const model = this.modelObservations.observe(ev, this.internalSessionId)
      if (model) yield { provider_models: [model] }
      stepReason = (ev.part as { reason?: unknown } | undefined)?.reason
      this.lastStep = { reason: stepReason, tokens: (ev.part as { tokens?: unknown } | undefined)?.tokens, wrote: this.stepWrote }
      this.stepWrote = false
      if (stepReason !== 'tool-calls') this.sawTerminal = true
      // The provider stopped the completion at the request's output cap.
      if (stepReason === 'length') this.sawNativeLength = true
    }
    const eventUsage = extractUsage(ev, this.outputCap !== null && isStepReceipt(ev))
    if (eventUsage && !isStepReceipt(ev)) this.fallbackUsage = eventUsage
    else if (eventUsage) {
      this.sawStepUsage = true
      if (eventUsage.output_tokens !== undefined) this.billedOutputTokens += eventUsage.output_tokens
      yield { usage: { ...eventUsage, model_call: true, model_requests: 1 } }
      if (this.outputCap) {
        // The output-budget plugin asks each call for only the remaining
        // allowance, so receipts normally land at or below the cap. This cut
        // is the backstop for spend the plugin cannot see, and the stop for
        // a continuation whose budget is already gone: the run ends
        // truncated here — never a `stop` success above the cap (#138).
        // The caller's `finally` terminates the process tree.
        if (this.billedOutputTokens > this.outputCap.cap || (this.billedOutputTokens === this.outputCap.cap && stepReason === 'tool-calls')) {
          yield { finish_reason: 'length', internal_session_id: this.internalSessionId }
          return true
        }
      }
    }
    if (type === 'error' || ev.error) {
      // When the event carries no message field, surface the raw event instead of the
      // constant string 'opencode error'. That constant reached run ledgers verbatim:
      // measured 2026-08-19 in discovery-lab, four director rounds died across two lines
      // with 'bridgeExecutor: bridge stream error: opencode: opencode error' as their
      // ONLY recorded cause, and the retry ladder burned ~48 minutes per round against a
      // failure nobody could read. An error the operator cannot see is one nobody fixes.
      // `data.message` FIRST, because that is where opencode actually puts it. Every error
      // in its SDK is a NamedError, `{ name, data: { message, ... } }`, and there is no
      // top-level `error.message` on any of them. opencode's own reader agrees:
      //   function b(j){ if(j.data?.message) return j.data.message
      //                  if(j.message) return j.message
      //                  if(j.name) return j.name
      //                  return "unknown error" }
      // Reading only `error.message` therefore missed EVERY error, and the raw-event
      // fallback below fired on all of them — 16 of them in this host's bridge logs, each
      // one a readable provider message rendered as an unreadable JSON dump truncated at
      // 400 chars, which is where `data` was being cut off.
      const errorObject = ev.error as { message?: unknown; name?: unknown; data?: { message?: unknown; statusCode?: unknown } } | undefined
      // opencode's APIError states the provider's HTTP status as `data.statusCode`. Without it a
      // provider's 429 ("Rate limit reached for requests", "Usage limit reached") reached
      // agent-runtime as bare prose, was classed a transient fault, and was retried every few
      // seconds instead of paused: magnetar-rust-20261017c ended 636 driver attempts that way.
      const status = providerStatus(errorObject?.data?.statusCode)
      const message = String(
        ev.message ??
          errorObject?.data?.message ??
          errorObject?.message ??
          errorObject?.name ??
          `opencode error event without a message: ${JSON.stringify(ev).slice(0, 400)}`,
      )
      // A completion the provider stopped at the output cap keeps the provider's words and says so in its type.
      const capped = opencodeOutputCapError(message, ev)
      this.sawError = capped === undefined
        ? { message, type: 'upstream', ...(status === undefined ? {} : { status }) }
        : { message: capped, type: OUTPUT_CAP_FAILURE }
      return false
    }

    // Reasoning rides `part.text` too, so it must be claimed before `extractText` would
    // yield it as assistant content.
    if (type === 'reasoning') {
      const reasoning = extractText(ev)
      if (reasoning) yield { reasoning }
      return false
    }
    const text = extractText(ev)
    if (text) {
      const assistant = (type === 'text' && ev.role !== 'user') ||
        (['message', 'message.completed'].includes(type) && ev.role === 'assistant')
      yield { content: text, ...(assistant ? { final_text: text } : {}) }
      this.emittedContent = true
      this.stepWrote = true
    }
    const toolCall = extractToolUse(ev)
    // `run` prints a tool part only once it has finished. A call the plugin reported at its
    // start gets only its outcome here; one it missed is reported whole, call and outcome.
    if (toolCall && !this.startedTools.has(toolCall.id)) { yield { tool_calls: [toolCall] }; this.emittedToolCall = this.stepWrote = true }
    const toolResult = extractToolResult(ev)
    if (toolResult) { this.watch.openTools.delete(toolResult.id); yield { tool_results: [toolResult] } }
    return false
  }
}

/**
 * The runner flag opencode reads as its experimental output-token maximum. Every
 * model request the process makes — title, answer steps, tool continuations,
 * subagent calls, opencode's own retries — carries
 * `max_tokens = min(model.limit.output, flag)`, or the flag alone when the model
 * catalog states no output limit. Measured on opencode 1.18.30 against a local
 * OpenAI-compatible endpoint: `Math.min(model.limit.output, flag) || flag`,
 * default 32000 when the flag is unset, and every invalid spelling (0, negative,
 * non-integer, non-numeric) silently ignored — which is why this bridge never
 * forwards an unvalidated request value. The flag has been in the binary at
 * least since 1.1.4. It caps ONE completion per call; it is not a run total.
 */
const OUTPUT_TOKEN_FLAG_ENV = 'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX'

/** Session title this bridge names for capped turns so opencode generates none. */
const CAPPED_TURN_TITLE = 'cli-bridge'

/** A positive safe integer, the only spelling the runner flag honors. */
function positiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** The operator's own flag value from the bridge environment, when valid. An invalid ambient value is ignored, exactly as the runner ignores it. */
function operatorOutputTokenFlag(): number | undefined {
  const raw = process.env[OUTPUT_TOKEN_FLAG_ENV]
  if (raw === undefined || !/^(0|[1-9][0-9]*)$/u.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** One explicitly capped opencode turn, resolved before anything spawns. */
export interface OpencodeOutputTokenCap {
  /** The cap every provider request this turn carries; never above the request's `max_tokens`. */
  cap: number
  /** Authorities that lowered the request value, so a refusal or receipt can name them. */
  loweredBy: Array<'operator' | 'agent_profile'>
}

/**
 * Resolve one caller-requested output cap for a native opencode turn.
 *
 * The request's `max_tokens` becomes the runner's experimental output-token
 * maximum for this one turn: every provider request the turn makes is bounded
 * on the wire (the flag's own `min` with the model catalog's output limit keeps
 * any lower model constraint), the per-turn output-budget plugin holds a hard
 * lease over the cap — each granted ask is reserved synchronously before
 * dispatch, one lease is outstanding at a time, and only a receipt attributed
 * to that exact attempt returns the unspent difference — so continuing runs
 * (tool continuations, subagents, retries) cannot bill past the cap and an
 * uncertain retry is refused before the wire, `--title` removes the one model
 * call whose billing prints no receipt, and the stream loop ends the turn
 * truncated at a receipt that spends the budget while more calls would follow —
 * never a `stop` success above the caller's budget. An explicitly lower
 * operator (`OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` in the bridge environment)
 * or `agent_profile.model.maxTotalOutputTokens` ceiling is preserved by `min`.
 *
 * Refused before spawn, because each is a cap the runner cannot honor:
 * - a `max_tokens` that is not a positive safe integer (the runner would
 *   silently ignore it and run at its 32000 default);
 * - a profile carrying `maxVisibleOutputTokens` or `maxReasoningTokens`
 *   beside the request cap: the runner exposes one total per-call ceiling and
 *   cannot preserve independent visible/reasoning budgets.
 *
 * `undefined` request `max_tokens` returns `null`: the turn has no budget, and
 * `opencodeOutputTokenFlag` gives each of its model calls the profile's cap,
 * when the profile names one.
 */
export function resolveOpencodeOutputTokenCap(
  req: Pick<ChatRequest, 'max_tokens'>,
  profile: { model?: AgentProfileModelHints } | null,
): OpencodeOutputTokenCap | null {
  const requested = req.max_tokens
  if (requested === undefined) return null
  if (!positiveSafeInteger(requested)) {
    throw new BackendError(
      `backend opencode cannot apply request max_tokens ${String(requested)}: the native output cap `
        + `(${OUTPUT_TOKEN_FLAG_ENV}) accepts a positive integer only, and any other spelling is silently ignored by the runner`,
      'parse_error',
      undefined,
      { providerDispatch: 'not_started' },
    )
  }
  const unsupported: string[] = []
  if (profile?.model?.maxVisibleOutputTokens !== undefined) unsupported.push('maxVisibleOutputTokens')
  if (profile?.model?.maxReasoningTokens !== undefined) unsupported.push('maxReasoningTokens')
  if (unsupported.length > 0) {
    throw new BackendError(
      `backend opencode cannot enforce agent_profile.model field(s): ${unsupported.sort().join(', ')}; `
        + 'the runner exposes one total per-call output cap, so request max_tokens cannot preserve independent visible/reasoning ceilings',
      'not_configured',
      undefined,
      { providerDispatch: 'not_started' },
    )
  }
  let cap = requested
  const loweredBy: Array<'operator' | 'agent_profile'> = []
  const profileCap = profileOutputTokenCap(profile)
  if (profileCap !== undefined && profileCap < cap) {
    cap = profileCap
    loweredBy.push('agent_profile')
  }
  const operator = operatorOutputTokenFlag()
  if (operator !== undefined && operator < cap) {
    cap = operator
    loweredBy.push('operator')
  }
  return { cap, loweredBy }
}

/** The profile's `model.maxTotalOutputTokens`, refused before spawn when the runner would silently ignore it. */
function profileOutputTokenCap(profile: { model?: AgentProfileModelHints } | null): number | undefined {
  const profileCap = profile?.model?.maxTotalOutputTokens
  if (profileCap === undefined || positiveSafeInteger(profileCap)) return profileCap
  throw new BackendError(
    `backend opencode cannot apply agent_profile.model.maxTotalOutputTokens ${String(profileCap)}: it must be a positive safe integer`,
    'parse_error',
    undefined,
    { providerDispatch: 'not_started' },
  )
}

/**
 * The runner flag one OpenCode launch sets: a request cap's value, or else the profile's
 * `model.maxTotalOutputTokens` lowered by the operator's own flag.
 *
 * The profile value on a request with no `max_tokens` bounds each model call the runner makes, as
 * the flag always does. It is not a turn total, so no budget plugin, pinned title or receipt
 * backstop comes with it. Without it such a turn ran every call at the runner's 32000 default,
 * which a reasoning model can spend on hidden reasoning alone: Braid's coding-agent profile on
 * Tangle Router `fireworks/glm-5p3-flash` ended 6 of 18 Terminal-Bench turns there (2026-12-15,
 * 36,096 tokens: 32000 plus the Router's 4096 reasoning headroom).
 *
 * Undefined leaves the launch as it was, including any operator flag already in the environment.
 */
export function opencodeOutputTokenFlag(
  outputCap: OpencodeOutputTokenCap | null,
  profile: { model?: AgentProfileModelHints } | null,
): number | undefined {
  if (outputCap) return outputCap.cap
  const profileCap = profileOutputTokenCap(profile)
  if (profileCap === undefined) return undefined
  const operator = operatorOutputTokenFlag()
  return operator !== undefined && operator < profileCap ? operator : profileCap
}

/** The environment that carries `opencodeOutputTokenFlag` to the runner. */
export function opencodeOutputTokenEnv(flag: number | undefined): NodeJS.ProcessEnv {
  return flag === undefined ? {} : { [OUTPUT_TOKEN_FLAG_ENV]: String(flag) }
}

/**
 * The failure type of a turn whose model stopped at its output cap before it wrote an answer or called a tool. Such a
 * turn has nothing to show: it ended as "no stream output" (`opencode run`) or as an empty success (a retained
 * session), and the cause was lost.
 */
export const OUTPUT_CAP_FAILURE = 'output_cap'

/** The runner's per-call cap when its flag is unset or invalid. */
const OPENCODE_DEFAULT_OUTPUT_TOKENS = 32_000

/**
 * Tangle Router's code for a stream that spent its whole output on hidden reasoning (tangle-router
 * lib/reasoning-starvation.ts). The Router sends it as an error frame of type `server_error` in place of the empty
 * `length` finish, and OpenCode carries that error object as JSON text in its own error's message.
 */
const REASONING_BUDGET_EXHAUSTED = 'reasoning_budget_exhausted'

/**
 * Why a turn whose last model call ended `length` before any answer or tool call failed: the cap in effect (the one
 * the Bridge set, else the operator's, else the runner's default) and what that call spent, when OpenCode reported it.
 */
export function opencodeOutputCapMessage(flag: number | undefined, tokens: unknown): string {
  const cap = flag ?? operatorOutputTokenFlag() ?? OPENCODE_DEFAULT_OUTPUT_TOKENS
  const counts = tokens !== null && typeof tokens === 'object' ? tokens as { output?: unknown; reasoning?: unknown } : {}
  const reasoning = nonnegativeFinite(counts.reasoning)
  const output = nonnegativeFinite(counts.output)
  const spent = [
    ...(reasoning === undefined ? [] : [`${reasoning} tokens on reasoning`]),
    ...(output === undefined ? [] : [`${output} tokens on visible output`]),
  ]
  return `the model reached its ${cap}-token output cap (finish_reason=length) before writing an answer`
    + (spent.length > 0 ? `; its last call spent ${spent.join(' and ')}` : '')
}

/**
 * The provider's own message when an OpenCode error reports a completion stopped at the output cap: Tangle Router's
 * `reasoning_budget_exhausted`, or any error naming `finish_reason=length`. Undefined for any other error.
 */
export function opencodeOutputCapError(message: string, error: unknown): string | undefined {
  const text = `${message} ${JSON.stringify(error) ?? ''}`
  if (!text.includes(REASONING_BUDGET_EXHAUSTED) && !text.includes('finish_reason=length')) return undefined
  try {
    const parsed = JSON.parse(message) as unknown
    if (typeof parsed === 'string' && parsed.length > 0) return parsed
    const record = parsed !== null && typeof parsed === 'object' ? parsed as { message?: unknown; error?: { message?: unknown } } : {}
    const inner = record.message ?? record.error?.message
    if (typeof inner === 'string' && inner.length > 0) return inner
  } catch {
    // Not JSON: the message is the provider's own text.
  }
  return message
}

function pickSessionId(ev: Record<string, unknown>): string | null {
  for (const k of ['session_id', 'sessionId', 'sessionID', 'session']) {
    const v = ev[k]
    if (typeof v === 'string' && v.length > 0) return v
    if (typeof v === 'object' && v !== null) {
      const id = (v as Record<string, unknown>).id
      if (typeof id === 'string' && id.length > 0) return id
    }
  }
  return null
}

function extractToolUse(ev: Record<string, unknown>): { id: string; name: string; arguments: string } | null {
  const part = ev.part as Record<string, unknown> | undefined
  const tool =
    (ev.tool_call as Record<string, unknown> | undefined)
    ?? (ev.toolCall as Record<string, unknown> | undefined)
    ?? (part?.type === 'tool' || part?.type === 'tool_call' ? part : undefined)
  if (!tool) return null
  const id = String(tool.id ?? tool.callID ?? tool.toolCallID ?? tool.tool_call_id ?? '')
  const name = String(tool.name ?? tool.tool ?? '')
  if (!id || !name) return null
  const state = tool.state as Record<string, unknown> | undefined
  const input = tool.input ?? state?.input ?? tool.arguments ?? {}
  return {
    id,
    name,
    arguments: typeof input === 'string' ? input : JSON.stringify(input),
  }
}

/** OpenCode 1.x calls every shell "bash". Its completed tool can carry a failed
 * command. An explicit null is timeout or abort, while omission attests neither.
 * https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/tool/shell.ts#L505-L551 */
export function opencodeShellOutcome(
  name: string,
  state: Record<string, unknown> | undefined,
): { exitCode?: number; error?: string } | undefined {
  if (name !== 'bash' || (state?.status !== 'completed' && state?.status !== 'error')) return
  const exit = (state.metadata as Record<string, unknown> | undefined)?.exit
  if (exit === null) return { error: 'Shell command timed out or was interrupted' }
  if (typeof exit !== 'number' || !Number.isSafeInteger(exit)) return
  return exit === 0 ? { exitCode: exit } : { exitCode: exit, error: `Shell command exited with code ${exit}` }
}

/** The finished tool part's outcome, keyed by the same id `extractToolUse` reports. */
function extractToolResult(
  ev: Record<string, unknown>,
): NonNullable<ChatDelta['tool_results']>[number] | null {
  const part = ev.part as Record<string, unknown> | undefined
  if (!part || (part.type !== 'tool' && part.type !== 'tool_call')) return null
  const state = part.state as Record<string, unknown> | undefined
  const status = state?.status
  if (status !== 'completed' && status !== 'error') return null
  const id = String(part.id ?? part.callID ?? part.toolCallID ?? part.tool_call_id ?? '')
  const name = String(part.name ?? part.tool ?? '')
  if (!id || !name) return null
  const result = toolResult(id, name, status === 'error', status === 'error' ? state?.error : state?.output)
  const shell = opencodeShellOutcome(name, state)
  if (shell?.exitCode !== undefined) result.exit_code = shell.exitCode
  if (shell?.error) {
    result.status = 'error'
    result.error ??= shell.error
  }
  return result
}

/** One `step-finish` part's model-call usage, as the one-shot stream reports it. */
export function opencodeStepUsage(part: Record<string, unknown>): UsageReceipt | null {
  return extractUsage({ part }, false)
}

function extractUsage(ev: Record<string, unknown>, cappedStep: boolean): UsageReceipt | null {
  const direct = ev.usage as Record<string, unknown> | undefined
  if (direct) {
    return usageFromValues({
      input_tokens: direct.input_tokens ?? direct.prompt_tokens ?? direct.input,
      fresh_input_tokens: direct.fresh_input_tokens ?? direct.input,
      cache_read_input_tokens: direct.cache_read_input_tokens ?? direct.cacheRead,
      cache_write_input_tokens: direct.cache_write_input_tokens ?? direct.cacheWrite,
      output_tokens: direct.output_tokens ?? direct.output,
      reasoning_output_tokens: direct.reasoning_output_tokens ?? direct.reasoning,
      cost: direct.cost ?? ev.cost,
    })
  }

  const part = ev.part as Record<string, unknown> | undefined
  const tokens = part?.tokens as Record<string, unknown> | undefined
  const cache = tokens?.cache as Record<string, unknown> | undefined
  const output = cappedStep ? verifiedStepOutput(tokens, part?.reason) : sumKnown([
    tokens?.output_tokens ?? tokens?.output,
    tokens?.reasoning,
  ])

  return usageFromValues({
    // OpenCode reports input/output *excluding* cache and reasoning.
    // OpenAI totals include those categories, so reconstruct full compute.
    input_tokens: sumKnown([
      tokens?.input_tokens ?? tokens?.input,
      cache?.read,
      cache?.write,
    ]),
    fresh_input_tokens: tokens?.input_tokens ?? tokens?.input,
    cache_read_input_tokens: cache?.read,
    cache_write_input_tokens: cache?.write,
    output_tokens: output,
    reasoning_output_tokens: cappedStep && output === undefined && tokens?.reasoning === 0
      ? undefined : tokens?.reasoning,
    cost: part?.cost ?? ev.cost,
  })
}

function usageFromValues(values: Record<string, unknown>): UsageReceipt | null {
  const inputTokens = nonnegativeFinite(values.input_tokens)
  const freshInputTokens = nonnegativeFinite(values.fresh_input_tokens)
  const cacheReadInputTokens = nonnegativeFinite(values.cache_read_input_tokens)
  const cacheWriteInputTokens = nonnegativeFinite(values.cache_write_input_tokens)
  const outputTokens = nonnegativeFinite(values.output_tokens)
  const reasoningOutputTokens = nonnegativeFinite(values.reasoning_output_tokens)
  const cost = nonnegativeFinite(values.cost)
  if (
    inputTokens === undefined
    && freshInputTokens === undefined
    && cacheReadInputTokens === undefined
    && cacheWriteInputTokens === undefined
    && outputTokens === undefined
    && cost === undefined
  ) return null
  return {
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
    ...(freshInputTokens !== undefined ? { fresh_input_tokens: freshInputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cache_read_input_tokens: cacheReadInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cache_write_input_tokens: cacheWriteInputTokens } : {}),
    ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoning_output_tokens: reasoningOutputTokens } : {}),
    cost_known: false,
    ...(cost !== undefined
      ? {
          estimated_cost: cost,
          cost_provenance: 'catalog-estimate' as const,
        }
      : {}),
  }
}

function isStepReceipt(ev: Record<string, unknown>): boolean {
  const type = String(ev.type ?? '')
  const partType = String((ev.part as Record<string, unknown> | undefined)?.type ?? '')
  return type === 'step_finish'
    || type === 'step-finish'
    || partType === 'step_finish'
    || partType === 'step-finish'
}

function nonnegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function sumKnown(values: unknown[]): number | undefined {
  let total = 0
  let sawValue = false
  for (const value of values) {
    const numeric = nonnegativeFinite(value)
    if (numeric === undefined) continue
    total += numeric
    sawValue = true
  }
  return sawValue ? total : undefined
}

function extractText(ev: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    ev.text,
    ev.content,
    (ev.message as Record<string, unknown> | undefined)?.text,
    (ev.message as Record<string, unknown> | undefined)?.content,
    (ev.delta as Record<string, unknown> | undefined)?.text,
    (ev.delta as Record<string, unknown> | undefined)?.content,
    (ev.part as Record<string, unknown> | undefined)?.text,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c
  }
  return null
}

/** A provider status stated as a field; the bridge never infers one from prose. */
function providerStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined
}

/**
 * A provider's retry wait, made visible.
 *
 * opencode retries a refused model call itself (`session/retry.ts`). A response with a
 * `retry-after` header sets the wait, capped only at 2^31 ms, and `run --format json` prints
 * nothing while it waits: it never emits the `session.status` retry event. The free seat answers
 * a spent quota with `429` and `retry-after: 47331` (13.1 h), so magnetar-rust-20261019b's root
 * slept in silence until this bridge's 4 h turn cap aborted it, and agent-runtime ended a 48 h run
 * on that abort. The plugin below prints opencode's own retry status as one stdout line, which
 * the event loop reads with the rest of the stream.
 *
 * It prints each tool call's start the same way. `run` prints a tool part only once it has
 * finished (`part.state.status` completed or error), so a 32-minute test battery read as 32 minutes
 * of model silence (magnetar-rust-20261018b), and agent-runtime could not bound a silent model
 * call on this backend. The part is on opencode's bus as `message.part.updated` with status
 * `running` from the moment the tool starts.
 */
const RETRY_SIGNAL_TYPE = 'cli-bridge.opencode-retry'
const TOOL_START_SIGNAL_TYPE = 'cli-bridge.opencode-tool-start'
const SIGNAL_PLUGIN = `// Written by cli-bridge for this turn. Prints retry status, tool starts, and native assistant model metadata.
export const CliBridgeSignals = async () => {
  const started = new Set()
  return {
    event: async ({ event }) => {
      const props = event?.properties
      const info = props?.info
      if (event?.type === 'message.updated' && info?.role === 'assistant' && !info.error) {
        process.stdout.write(JSON.stringify({
          type: ${JSON.stringify(OPENCODE_MODEL_SIGNAL)},
          sessionID: info.sessionID,
          messageID: info.id,
          providerID: info.providerID,
          modelID: info.modelID,
        }) + '\\n')
        return
      }
      if (event?.type === 'session.status' && props?.status?.type === 'retry') {
        process.stdout.write(JSON.stringify({
          type: ${JSON.stringify(RETRY_SIGNAL_TYPE)},
          sessionID: props.sessionID,
          attempt: props.status.attempt,
          message: props.status.message,
          next: props.status.next,
          timestamp: Date.now(),
        }) + '\\n')
        return
      }
      const part = props?.part
      if (event?.type !== 'message.part.updated' || part?.type !== 'tool') return
      if (part.state?.status !== 'running' || started.has(part.id)) return
      started.add(part.id)
      process.stdout.write(JSON.stringify({
        type: ${JSON.stringify(TOOL_START_SIGNAL_TYPE)},
        partSession: part.sessionID,
        part: { type: 'tool', id: part.id, callID: part.callID, tool: part.tool, state: { status: 'running', input: part.state.input } },
        timestamp: Date.now(),
      }) + '\\n')
    },
  }
}
`

/**
 * Put the plugin in the turn's private config directory. A turn without an AgentProfile has
 * none: opencode would read the operator's own config directory, which this bridge never writes.
 */
function installSignals(configDir: string | undefined): void {
  if (configDir === undefined) return
  const pluginDir = join(configDir, 'plugin')
  mkdirSync(pluginDir, { recursive: true, mode: 0o755 })
  writeFileSync(join(pluginDir, 'cli-bridge-signals.js'), SIGNAL_PLUGIN, { mode: 0o644 })
}

/** The provider's part of a long-wait refusal; with the wait, the reset and a type it stays within a 512-character detail. */
const RETRY_MESSAGE_CHARS = 360

/**
 * The refusal a retry wait longer than {@link RETRY_WAIT_LIMIT_MS} stands for, or `null` for a
 * short wait opencode should sit out. It carries `upstream_unavailable` rather than a status:
 * opencode's retry status names no HTTP status, and the bridge never infers one. agent-runtime
 * pauses on that code, and a `reset at` time within its hold window holds the run until then.
 * `ev` is opencode's retry status (`message`, `next`) with the time it was seen as `timestamp`.
 */
export function longRetryWait(ev: Record<string, unknown>): BackendFailureReason | null {
  const next = typeof ev.next === 'number' ? ev.next : NaN
  const now = typeof ev.timestamp === 'number' ? ev.timestamp : Date.now()
  const reset = new Date(next)
  if (!Number.isFinite(reset.getTime()) || !Number.isFinite(now) || next - now <= RETRY_WAIT_LIMIT_MS) return null
  const resetAt = reset.toISOString()
  // The wait and the reset time end the message, so a long provider message is cut instead of them.
  const provided = typeof ev.message === 'string' ? ev.message.replace(/\s+/gu, ' ').trim().slice(0, RETRY_MESSAGE_CHARS) : ''
  const message = provided || 'the provider refused the call'
  return {
    message: `${message}; the provider asked opencode to wait ${Math.round((next - now) / 1000)} s before retrying, reset at ${resetAt}`,
    resetAt,
    type: 'upstream_unavailable',
  }
}
