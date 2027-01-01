/** Codex native execution and retained context import; cli-bridge owns the JSONL and app-server transports. */

import { withResolvedResources } from '../profile-resources.js'
import { retainedNativeCapture } from '../executors/retained-native-capture.js'
import { basename, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { registerJailReadable } from '../jail/index.js'
import { ensurePrivateDataDirectory } from '../runtime/single-instance.js'
import type { BackendFailureReason, ChatDelta, ChatRequest, BackendHealth, NativeRunnerCommand, NativeSession, NativeSessionBackend,
  NativeSubscriptionInvocation, PreparedContextTransfer, RetainedLaunchCapture } from './types.js'
import { versionHealth } from './health.js'
import { BackendError, BRIDGE_RESERVED_FAILURE_CODES, terminalOutcome } from './types.js'
import { assertModeSupported } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import {
  admitNativeSubscription,
  contextTransferRoute,
  profileExecutionIdentity,
  provisionProfileWorkspace,
  resolveAgentProfile,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import {
  codexMcpThreadConfig,
  materializeMcpServersForCodex,
} from './codex-mcp.js'
import {
  resolveMcpServers,
} from './profile-mcp.js'
import {
  resolvePromptMessages,
} from './profile-prompt.js'
import { codexFileChanges, codexMcpArguments, codexToolOutput } from './codex-tool-result.js'
import { flattenMessages, toolResult } from './content.js'
import { validateUpstreamBaseUrl } from './pi-inference-transport.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { sanitizeHostEnv } from '../executors/host.js'
import type { CodexCatalogReader, NativeModelFacts } from '../native-catalog.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertSuccessfulHarnessExit, readProcessLines, waitForHarnessExit } from './process-lines.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { confirmedExecReport, publicCodexStderr, publicCodexText } from './codex-diagnostics.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { hasCodexEnvAuth, isCodexSubscriptionAuth, prepareCodexJailAuth, refreshExpiringCodexAuth } from './codex-auth.js'
import { nativeReasoningControl, workspaceCwdPathForBase, type AgentEnvironmentCapabilities, type ContextTransferRequest } from '@tangle-network/agent-interface'
import { CODEX_NATIVE_IMPORT_SINCE, CodexContextTransfer, validateCodexContextTransfer } from './codex-context-transfer.js'
import { nativeImportVersion } from './native-import-version.js'
import { CODEX_DISABLED_FEATURE_ARGS, assertWorkspacePlanSupported, materializeProfile } from '@tangle-network/agent-profile-materialize'
import { chatContinuing, runnerDelta, type RunnerWatch } from './runner-continuation.js'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import { resolveControls } from '@tangle-network/cli-agent-registry/harness-contracts/controls'
import { USAGE_ROWS, type UsageRow } from '@tangle-network/harness-sessions'
import { acpNativeCapabilities, openNativeSession, type OpenNativeSessionOptions, type ServerRequest } from './live-session-native.js'
import { rowLaunch } from './wire-backend.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'
import { hostRequestJail } from '../jail/host-request.js'

export interface CodexBackendOptions {
  bin: string
  timeoutMs: number
  /** Bridge-owned native state; session execution leases serialize access. */
  stateDir?: string
  /** Subprocess spawner; defaults to the host executor. */
  spawner?: Spawner
  /** The Bridge's jail settings; a retained session resolves its jail from them, as the chat route does for a one-shot. */
  jailEnv?: NodeJS.ProcessEnv
}

/** Bound on each app-server request of a retained session. */
const NATIVE_REQUEST_TIMEOUT_CAP_MS = 30_000
/** A command list answers a menu: it waits this long for a runner slot, and gives up after this long in all. */
const COMMANDS_SLOT_WAIT_MS = 5_000
const COMMANDS_TIMEOUT_MS = 15_000

/**
 * The JSON Schema Codex `exec --output-schema` should constrain, taken from
 * the analyst profile's `response_format`. The OpenAI envelope stays off the
 * file: Codex wants the schema of the final response itself.
 */
export function codexExecOutputSchema(req: ChatRequest): Record<string, unknown> | undefined {
  const metadata = req.agent_profile?.model?.metadata
  if (metadata === undefined || typeof metadata !== 'object') return undefined
  const extraBody = (metadata as { extraBody?: unknown }).extraBody
  if (extraBody === undefined || typeof extraBody !== 'object') return undefined
  const format = (extraBody as { response_format?: unknown }).response_format
  if (format === undefined || typeof format !== 'object') return undefined
  const typed = format as { type?: unknown; json_schema?: unknown }
  if (typed.type !== 'json_schema' || typed.json_schema === undefined || typeof typed.json_schema !== 'object') {
    return undefined
  }
  const schema = (typed.json_schema as { schema?: unknown }).schema
  if (schema === undefined || typeof schema !== 'object' || Array.isArray(schema)) return undefined
  return schema as Record<string, unknown>
}

type SessionControl = NonNullable<OpenNativeSessionOptions['controls']>[number]

const CODEX_ROW = HARNESS_ROWS.codex
const CODEX_LAUNCH = rowLaunch(CODEX_ROW, 'codex-app-server')
const CODEX_USAGE: UsageRow | null = (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[CODEX_ROW.events.usage] ?? null

/**
 * A thread's launch settings (`thread/start`, `thread/resume`): approval policy `untrusted`, so every approval Codex
 * asks for reaches the Bridge, which answers it by the turn's interaction policy; the profile's sandbox, kept
 * inside the Bridge jail; and, on the user's own Codex home, the request's MCP servers as config overrides.
 */
/**
 * Codex asks approval for an MCP tool call as an `mcpServer/elicitation/request` whose `_meta` names the kind
 * `mcp_tool_call`; the shared driver does not raise it, so the Bridge does, as a permission. An MCP server's own
 * form is declined.
 */
const CODEX_MCP_TOOL_APPROVAL: ServerRequest = {
  method: 'mcpServer/elicitation/request',
  when: (params) => (params._meta as Record<string, unknown> | undefined)?.codex_approval_kind === 'mcp_tool_call',
  payload: (params) => {
    const meta = (params._meta ?? {}) as Record<string, unknown>
    const tool = [params.serverName, meta.tool_name].filter((part) => typeof part === 'string' && part).join('.')
    return { toolName: tool || 'MCP tool', input: meta.tool_params ?? (typeof params.message === 'string' ? { message: params.message } : {}) }
  },
  answer: (allowed) => allowed ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null },
}

function codexThread(readOnly: boolean, config?: Record<string, unknown>): Record<string, unknown> {
  return { approvalPolicy: 'untrusted', sandbox: readOnly ? 'read-only' : 'danger-full-access', ...(config ? { config } : {}) }
}

export class CodexBackend implements NativeSessionBackend {
  readonly userHostConfiguration = true
  /** An isolated session's CODEX_HOME, with its thread store, is stateDir/sha256(session id) (`nativeHome`). */
  readonly nativeStatePerSession = 'isolated'
  readonly nativeResume = true
  readonly nativePlanMode = true
  readonly nativeImageInput = true
  readonly name = 'codex'
  readonly nativeModes = ['byob'] as const
  readonly defaultExecutionTimeoutMs: number
  // `codex exec` reports a reroute, a kept-open session does not yet (#609), and the capability document covers both.
  readonly modelReroutes = false
  private readonly spawner: Spawner
  private authPreparationTail: Promise<void> = Promise.resolve()
  private nativeImportProtocolQualified = false
  constructor(private readonly opts: CodexBackendOptions) {
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.spawner = opts.spawner ?? scopedHostSpawner
  }

  matches(model: string): boolean {
    const m = model.toLowerCase()
    return m === 'codex' || m.startsWith('codex/')
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    const health = await versionHealth(this.name, this.opts.bin, this.spawner, undefined, signal)
    this.nativeImportProtocolQualified = health.state === 'ready'
      && nativeImportVersion(health.version, CODEX_NATIVE_IMPORT_SINCE) !== undefined
    return health
  }

  /** The existing app-server transport reads the exact native route; it never creates a thread or turn. */
  readonly readCatalog: CodexCatalogReader = async ({ model, cwd, env, flags, signal, listModels }): Promise<NativeModelFacts> => {
    if (this.spawner.executionEnvironment !== 'host') return { provider: null, status: 'unknown', authMode: 'unknown', source: 'native_status', fix: 'codex login status' }
    signal?.throwIfAborted()
    const args = ['app-server', '--listen', 'stdio://']
    const selection = splitCodexModel(this.extractModel(model))
    if (selection.provider && selection.provider !== this.name) args.push('-c', `model_provider=${JSON.stringify(selection.provider)}`)
    if (selection.model) args.push('-c', `model=${JSON.stringify(selection.model)}`)
    args.push(...codexConfigFlags(flags))
    const effectiveEnv = sanitizeHostEnv(env, cwd)!
    // Pin the same native home as execution; a PATH wrapper must not allocate another account for a probe.
    effectiveEnv.CODEX_HOME ??= effectiveEnv.HOME ? join(effectiveEnv.HOME, '.codex') : undefined
    const timeoutMs = 10_000
    const timeout = AbortSignal.timeout(timeoutMs)
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout
    let native: CodexContextTransfer | undefined
    try {
      native = new CodexContextTransfer(await this.spawner(this.opts.bin, args, { signal: bounded, stdio: ['pipe', 'pipe', 'pipe'], cwd, env: effectiveEnv }), undefined, bounded, () => {})
      await native.initialize()
      const facts = await native.readNativeFacts(cwd, listModels)
      signal?.throwIfAborted()
      if (effectiveEnv.CODEX_API_KEY?.trim()) Object.assign(facts, { status: 'configured', authMode: 'api_key', fix: process.env.CODEX_API_KEY === effectiveEnv.CODEX_API_KEY ? 'unset CODEX_API_KEY' : 'codex login status' })
      if (effectiveEnv.OPENAI_BASE_URL || effectiveEnv.CODEX_ACCESS_TOKEN) Object.assign(facts, { status: 'unknown', authMode: 'unknown', source: 'native_status', fix: 'codex login status' })
      return facts
    } catch (error) {
      signal?.throwIfAborted()
      if (!timeout.aborted) throw error
      throw new BackendError(`Codex subscription probe timed out after ${timeoutMs / 1000} s at ${native?.lastMethod ?? 'spawn'}`,
        'timeout', error, { providerDispatch: 'not_started' })
    } finally { await native?.close() }
  }

  contextTransferAvailable(): boolean {
    return Boolean(this.opts.stateDir) && this.nativeImportProtocolQualified
  }

  validateContextTransfer(request: ContextTransferRequest): void {
    if (!this.opts.stateDir) {
      throw new BackendError('Codex native context import requires the retained host executor state directory', 'capability_denied')
    }
    const profile = validateCodexContextTransfer(request)
    const req = codexTransferChatRequest(request)
    const effort = nativeReasoningControl('codex', resolveRequestedReasoningEffort(req, null))
    profileExecutionIdentity(req, null, 'codex', effort)
    assertWorkspacePlanSupported(materializeProfile(withResolvedResources(profile), 'codex', { skip: ['mcp'], binds: ['codex.developer-instructions'] }))
  }

  async prepareContextTransfer(
    request: ContextTransferRequest,
    _environmentId: string,
    signal: AbortSignal,
  ): Promise<PreparedContextTransfer> {
    this.validateContextTransfer(request)
    if (!this.contextTransferAvailable()) throw new BackendError(`installed Codex cannot take imported history (needs ${CODEX_NATIVE_IMPORT_SINCE} or a later release of that major version)`, 'capability_denied')
    const stateDir = this.opts.stateDir
    if (!stateDir) throw new BackendError('Codex native context import requires the retained host executor state directory', 'capability_denied')
    const req = codexTransferChatRequest(request)
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd)
    const effort = nativeReasoningControl('codex', resolveRequestedReasoningEffort(req, null))
    const provisioned = provisionProfileWorkspace(req, null, 'codex', cwd, profileExecutionIdentity(req, null, 'codex', effort))
    let codexHome: ReturnType<typeof materializeMcpServersForCodex>
    const release = (): void => { try { codexHome?.cleanup() } finally { provisioned.cleanup?.() } }
    let prepared: CodexContextTransfer | undefined
    try {
      // The same per-session home the first `codex exec resume` turn uses.
      const sessionId = request.plan.destination.sessionId
      const nativeHome = ensurePrivateDataDirectory(join(stateDir, createHash('sha256').update(sessionId).digest('hex')))
      const releasePreparation = await this.acquireAuthPreparation(signal)
      try {
        codexHome = materializeMcpServersForCodex(resolveMcpServers(req, null, { backend: this.name, privateMcpConfig: true }), resolveCodexAuthPath(), nativeHome)
      } finally {
        releasePreparation()
      }
      const args = ['app-server', '--listen', 'stdio://', ...provisioned.flags, ...CODEX_DISABLED_FEATURE_ARGS]
      const { provider, model: modelArg } = splitCodexModel(this.extractModel(req.model))
      if (provider && provider !== this.name) args.push('-c', `model_provider=${JSON.stringify(provider)}`)
      if (modelArg) args.push('-c', `model=${JSON.stringify(modelArg)}`)
      if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`)
      signal.throwIfAborted()
      const spawned = await this.spawner(this.opts.bin, args, {
        signal, stdio: ['pipe', 'pipe', 'pipe'], cwd,
        env: { ...process.env, ...provisioned.env, CODEX_HOME: nativeHome }, sessionId,
      })
      prepared = new CodexContextTransfer(spawned, request, signal, release, provisioned.receipt)
      await prepared.initialize()
      return prepared
    } catch (error) {
      if (prepared) await prepared.close()
      else release()
      throw error
    }
  }

  nativeCapabilities(): AgentEnvironmentCapabilities {
    // The session's wire and interactions from the row; Codex lowers an agent profile itself (provisionProfileWorkspace).
    // Codex asks a question only in plan mode, and its plan turn ends in a plan the session asks the caller to decide.
    return { ...acpNativeCapabilities(this.name, {}, CODEX_ROW, ['permission', 'question', 'plan']), profile: genericCliBridgeCapabilities(this.name).profile }
  }

  /**
   * A retained thread on `codex app-server` (the shared codex-app-server wire client), which takes input mid-turn. It starts as a
   * one-shot turn does: the same jail, profile workspace, per-session CODEX_HOME with the turn's MCP servers, Router
   * route and subscription admission.
   */
  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal, evidence?: RetainedLaunchCapture): Promise<NativeSession> {
    // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
    req.jailSpec ??= hostRequestJail(req, this.name, this.opts.jailEnv ?? process.env)
    const { cwd, spawned, releaseState, invocation, readOnly, threadConfig, capture, controls, refreshAuth } = await this.launch(req, session,
      signal ?? new AbortController().signal, { head: [...CODEX_LAUNCH.args, '--listen', 'stdio://'], stdio: ['pipe', 'pipe', 'pipe'], evidence })
    const cleanup = capture ? async () => { try { await capture.close() } finally { releaseState() } } : releaseState
    if (spawned.spawnError?.() || !spawned.child.stdin || !spawned.child.stdout) {
      await terminateSpawned(spawned).finally(() => { spawned.release(); void cleanup() })
      throw new BackendError('codex app-server failed to start with stdin and stdout pipes', 'upstream', spawned.spawnError?.())
    }
    req.subscriptionAdmission?.require()
    const native = await openNativeSession(CODEX_LAUNCH, spawned, {
      name: this.name,
      capabilities: this.nativeCapabilities(),
      cwd: cwd ?? process.cwd(),
      mcpServers: [],
      resumeSessionId: session?.internalId || null,
      setup: { meta: codexThread(readOnly, threadConfig), config: [] },
      controls,
      ...(CODEX_USAGE ? { usageRow: CODEX_USAGE } : {}),
      serverRequests: [CODEX_MCP_TOOL_APPROVAL],
      requestTimeoutMs: this.opts.timeoutMs > 0 ? Math.min(this.opts.timeoutMs, NATIVE_REQUEST_TIMEOUT_CAP_MS) : NATIVE_REQUEST_TIMEOUT_CAP_MS,
      cleanup,
      // Codex's telemetry subscriber writes turn and thread spans to stderr; an error relays only what precedes them.
      publicStderr: publicCodexStderr,
      publicText: publicCodexText,
    }, signal)
    const turn = native.turn.bind(native)
    return Object.assign(native, {
      ...(capture && { captureTurn: capture.bind(native) }),
      // The runner outlives its first turn, and the account may have come near its expiry since.
      ...(refreshAuth && { async *turn(...args: Parameters<typeof turn>) { await refreshAuth(args[1]); yield* turn(...args) } }),
      ...(spawned.slot ? { executorSlot: spawned.slot } : {}),
      // A later turn reuses this server, so it re-presents the launch that was admitted.
      async admitSubscription(admission: NonNullable<ChatRequest['subscriptionAdmission']>): Promise<void> {
        await admitNativeSubscription({ ...req, subscriptionAdmission: admission }, invocation)
        admission.require()
      },
    })
  }

  /**
   * The command list of a short-lived app-server started the way a session's runner starts. It opens no thread
   * and calls no model. A session with a live runner asks that runner instead (its session's `commands`).
   * This one gives up after {@link COMMANDS_TIMEOUT_MS}.
   */
  async nativeCommands(req: ChatRequest, signal?: AbortSignal): Promise<NativeRunnerCommand[]> {
    req.jailSpec ??= hostRequestJail(req, this.name, this.opts.jailEnv ?? process.env)
    const stop = AbortSignal.any([AbortSignal.timeout(COMMANDS_TIMEOUT_MS), ...(signal ? [signal] : [])])
    const { cwd, spawned, releaseState } = await this.launch({ ...req, acquireDeadlineMs: COMMANDS_SLOT_WAIT_MS }, null, stop,
      { head: [...CODEX_LAUNCH.args, '--listen', 'stdio://'], stdio: ['pipe', 'pipe', 'pipe'] })
    if (spawned.spawnError?.() || !spawned.child.stdin || !spawned.child.stdout) {
      await terminateSpawned(spawned).finally(() => { spawned.release(); releaseState() })
      throw new BackendError('codex app-server failed to start with stdin and stdout pipes', 'upstream', spawned.spawnError?.())
    }
    // An ephemeral, read-only thread: nothing is written to the thread store and no model is called.
    const native = await openNativeSession(CODEX_LAUNCH, spawned, { name: this.name, capabilities: this.nativeCapabilities(),
      cwd: cwd ?? process.cwd(), mcpServers: [], resumeSessionId: null, setup: { meta: { ...codexThread(true), ephemeral: true }, config: [] },
      requestTimeoutMs: COMMANDS_TIMEOUT_MS, cleanup: releaseState, publicStderr: publicCodexStderr, publicText: publicCodexText }, stop)
    try {
      return await native.commands()
    } finally {
      await native.close().catch(() => {})
    }
  }

  /** One turn; it continues once in the same native thread when its runner dies (see `chatContinuing`). */
  chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    return chatContinuing(this, req, session, signal)
  }

  /** One runner process; `session.internalId` resumes with `codex exec resume <id>`. */
  async *runRunner(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
    watch: RunnerWatch,
  ): AsyncIterable<ChatDelta> {
    const outputSchema = codexExecOutputSchema(req)
    const schemaDir = outputSchema === undefined ? undefined : mkdtempSync(join(tmpdir(), 'codex-output-schema-'))
    const schemaPath = schemaDir === undefined ? undefined : join(schemaDir, 'schema.json')
    const head = ['exec', '--json', '--skip-git-repo-check']
    if (schemaPath !== undefined) head.push('--output-schema', schemaPath)
    let launched: Awaited<ReturnType<CodexBackend['launch']>>
    try {
      if (outputSchema !== undefined && schemaPath !== undefined) writeFileSync(schemaPath, JSON.stringify(outputSchema))
      launched = await this.launch(req, session, signal, {
      // `codex exec resume <id> <prompt>` if we have one, else `codex exec <prompt>`. --json emits JSONL events.
      head,
      ...(session?.internalId ? { resume: session.internalId } : {}),
      tail: () => ['--', flattenMessages(resolvePromptMessages(req, session, 'codex'))],
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    } catch (error) {
      if (schemaDir !== undefined) rmSync(schemaDir, { recursive: true, force: true })
      throw error
    }
    const { cwd, spawned, releaseState } = launched
    const child = spawned.child
    const releaseSpawner = spawned.release
    const nativeStore = spawned.effectiveNativeStore ? { effective_native_store: spawned.effectiveNativeStore } : {}

    // Capture both errors already observed by the spawner and errors emitted after this listener attaches.
    let spawnErrorMessage = spawned.spawnError?.()?.message ?? ''
    child.on('error', (err) => { spawnErrorMessage = err.message })

    // The durable run owns the deadline and delivers it through this signal.
    const onAbort = (): void => { void terminateSpawned(spawned) }
    signal.addEventListener('abort', onAbort, { once: true })

    let emittedToolCall = false
    let terminationOutcome: 'stopped' | 'failed' | 'unknown' | null = null
    const finishProcess = async (): Promise<'stopped' | 'failed' | 'unknown'> => {
      terminationOutcome ??= await terminateSpawned(spawned)
      return terminationOutcome
    }
    try {
      if (signal.aborted) {
        onAbort()
        throw new BackendError('Codex launch was aborted', 'aborted')
      }
      if (child.pid !== undefined) {
        watch.pid = child.pid
        yield runnerDelta(this.name, child.pid, spawned, req.mode ?? 'byob', cwd, req)
      }
      let internalSessionId: string | undefined
      const stderr = new BoundedDiagnosticBuffer()
      child.stderr?.on('data', (b) => { stderr.append(b) })
      if (spawnErrorMessage) {
        throw new BackendError(`codex spawn failed: ${spawnErrorMessage}`, 'upstream')
      }
      if (!child.stdout) {
        throw new BackendError('codex subprocess has no stdout pipe', 'upstream')
      }
      let sawError: BackendFailureReason | null = null
      let turnFailed = false
      let sawTerminal = false
      let usage: ChatDelta['usage']
      const servedModels = new Set<string>()
      let beforeTools: ReturnType<typeof confirmedExecReport> | null = undefined
      const publicCalls = new Map<string, number>()

      for await (const event of readProcessLines({ child, stdout: child.stdout })) {
        if (event.kind !== 'line') continue
        const line = event.line
        if (!line.trim()) continue
        let ev: Record<string, unknown>
        try { ev = JSON.parse(line) as Record<string, unknown> } catch { continue }

        const type = String(ev.type ?? '')

        if (type === 'thread.started' && typeof ev.thread_id === 'string') {
          internalSessionId = ev.thread_id
          watch.nativeSessionId = internalSessionId
          yield { internal_session_id: internalSessionId, ...nativeStore }
          continue
        }

        if (type === 'turn.started') {
          yield { activity: { type: 'turn.started' } }
          continue
        }

        // Codex prints `error` for a dropped stream it is about to retry too, so only `turn.failed`, an error after
        // `turn.completed`, the exit status and a missing `turn.completed` decide that the turn failed.
        if (type === 'error' || type === 'turn.failed') {
          turnFailed ||= type === 'turn.failed' || sawTerminal
          const reason = codexFailureReason(asRecord(ev.error) ?? ev)
          // `turn.failed` repeats the words of the `error` before it, without the code.
          if (reason.type !== 'upstream' || reason.message !== sawError?.message) sawError = reason
          continue
        }

        const served = reroutedModel(ev)
        if (served) {
          if (!servedModels.has(served)) yield { model: served, provider_models: [served] }
          servedModels.add(served)
          continue
        }

        const item = asRecord(ev.item)
        const tool = item?.type
        const failed = item?.status === 'failed' || item?.status === 'declined' || (typeof item?.exit_code === 'number' && item.exit_code !== 0)
          || (tool === 'mcp_tool_call' && (item?.error != null || asRecord(item?.result)?.isError === true))
        if ((type === 'item.started' || type === 'item.completed')
          && (tool === 'command_execution' || tool === 'web_search' || tool === 'file_change' || tool === 'mcp_tool_call')) {
          // Separate pipes can race. If a tool arrives first, leave this attempt
          // unconfirmed even if a matching diagnostic is delivered later.
          if (beforeTools === undefined) beforeTools = confirmedExecReport(stderr, internalSessionId) ?? null
          const id = typeof item?.id === 'string' && item.id ? item.id : undefined
          const call = id ? publicCalls.get(id) ?? (watch.lastActivityCall = (watch.lastActivityCall ?? 0) + 1) : undefined
          if (id && call !== undefined) {
            if (type === 'item.started') publicCalls.set(id, call)
            else publicCalls.delete(id)
          }
          const activityType = type === 'item.started' ? 'tool.started' : failed ? 'tool.failed' : 'tool.completed'
          yield { activity: { type: activityType, tool, ...(call === undefined ? {} : { call }) } }
        }
        const toolCall = type === 'item.started' || type === 'item.completed' ? extractToolCall(item) : null
        if (toolCall && item) {
          // Announce a tool when it starts and answer it when it ends, so the
          // retained run shows which call was in flight if its runner dies.
          if (!watch.openTools.has(toolCall.id)) {
            yield { tool_calls: [toolCall] }
            emittedToolCall = true
            watch.textBounded = true
          }
          if (type === 'item.started') watch.openTools.set(toolCall.id, toolCall.name)
          else {
            watch.openTools.delete(toolCall.id)
            const result = toolResult(toolCall.id, toolCall.name, failed, codexToolOutput(item))
            if (tool === 'command_execution' && typeof item.exit_code === 'number' && Number.isSafeInteger(item.exit_code)) {
              result.exit_code = item.exit_code
            }
            yield { tool_results: [result] }
          }
          continue
        }

        const text = extractText(ev)
        if (text) {
          // `codex exec --json` reports each item whole, and reports no item at all for some tool use (codex-cli
          // 0.172.0: an image view, or a code-mode `exec` call that runs no nested command), so two messages can
          // arrive with no tool call between them. Only there does a later item's text start a new paragraph: glued
          // to the message before it, the final message loses the line start its settle object is found by. After a
          // reported tool call the consumer draws the boundary, as for every other backend.
          const content: string = item && watch.textBounded === false && !text.startsWith('\n') ? `\n\n${text}` : text
          watch.textBounded = content.endsWith('\n')
          yield { content, ...(item?.type === 'agent_message' ? { final_text: text } : {}) }
        }

        if (type === 'turn.completed' || type === 'thread.completed') {
          sawTerminal = true
          usage = normalizeCodexUsage(ev.usage) ?? usage
          continue
        }
      }

      const closed = await waitForHarnessExit(spawned)
      // A signal the bridge did not send, before the turn's terminal event: the runner was killed.
      if (!sawTerminal && closed.signal !== null) watch.exit = closed.signal
      if (usage) yield { usage }

      if (signal.aborted) {
        await finishProcess()
        yield { finish_reason: 'error', internal_session_id: internalSessionId, ...nativeStore }
        return
      }
      // Codex exits 1 for a turn the provider refused; any other status is Codex itself dying.
      if (sawError && (turnFailed || closed.code === 1 || (!sawTerminal && closed.code === 0))) {
        // Ended through the delta envelope, not a throw: `BackendError.code` is the
        // bridge's own closed taxonomy and cannot carry a provider discriminant, while
        // the terminal error delta reaches the caller with it. The route answers both
        // shapes 502 (`BackendReportedFailureError`), so only the code is new.
        if (await finishProcess() !== 'stopped') {
          throw new BackendError('Codex process termination is unconfirmed', 'upstream')
        }
        yield { ...terminalOutcome('codex', sawError, emittedToolCall), internal_session_id: internalSessionId, ...nativeStore }
        return
      }
      await assertSuccessfulHarnessExit(spawned, 'codex', () => [publicCodexStderr(stderr).trim(), sawError?.message].filter(Boolean).join('\n'))
      if (!sawTerminal)
        throw new BackendError('Codex launch ended without a native terminal event', 'parse_error')
      if (await finishProcess() !== 'stopped')
        throw new BackendError('Codex process termination is unconfirmed', 'upstream')
      if (signal.aborted) throw new BackendError('Codex launch was aborted', 'aborted')
      const confirmed = confirmedExecReport(stderr, internalSessionId)
      if (confirmed && (!session?.internalId || session.internalId === internalSessionId)
        && (beforeTools === undefined || beforeTools?.turn === confirmed.turn && beforeTools.model === confirmed.model)
        && !servedModels.has(confirmed.model)) {
        yield { model: confirmed.model, provider_models: [confirmed.model] }
      }
      yield { finish_reason: emittedToolCall ? 'tool_calls' : 'stop', internal_session_id: internalSessionId, ...nativeStore }
    } finally {
      signal.removeEventListener('abort', onAbort)
      // Reap the whole subtree — codex spawns sub-processes for MCP
      // tool calls, model HTTP I/O, etc. and we owe them a clean exit.
      try {
        // A continuation needs proof the whole tree is gone: a scope that cgroup.kill emptied.
        watch.drained = await finishProcess() === 'stopped' && spawned.scope !== undefined
      } finally {
        try { releaseSpawner() } finally {
          try { releaseState() } finally {
            if (schemaDir !== undefined) rmSync(schemaDir, { recursive: true, force: true })
          }
        }
      }
    }
  }

  /**
   * Prepare and spawn one Codex process the way every Codex turn starts: the profile workspace, a per-session
   * CODEX_HOME holding the turn's MCP servers, the Router route, the jail's access-only auth seed, and
   * subscription admission on the final inputs. `head` names the subcommand (`exec ...` or `app-server ...`);
   * `-c` selectors follow it in last-wins order, then `tail`.
   */
  private async launch(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
    command: { head: string[]; resume?: string; tail?: () => string[]; stdio: ['ignore' | 'pipe', 'pipe', 'pipe']; evidence?: RetainedLaunchCapture },
  ): Promise<{ cwd: string | undefined; spawned: Awaited<ReturnType<Spawner>>; releaseState: () => void;
    invocation: NativeSubscriptionInvocation; readOnly: boolean; capture?: ReturnType<typeof retainedNativeCapture>
    /** `thread/start` config overrides: the request's MCP servers when the thread runs on the user's own Codex home. */
    threadConfig?: Record<string, unknown>
    /** What the row sets on an open app-server session rather than at launch: its model, until the session selects another. */
    controls: SessionControl[]
    /** Refreshes the shared account before a turn that would outlast its token; absent when the runner cannot rotate it. */
    refreshAuth?: (signal: AbortSignal) => Promise<void> }> {
    // The host user's configuration is the user's own Codex home: its config.toml with their MCP servers, AGENTS.md,
    // skills, prompts, hooks and thread store. The Bridge reads it in place and writes nothing there, so no private
    // home is made and the request's MCP servers travel as thread config overrides.
    const userSetup = req.hostConfiguration === 'user'
    // A jail gives the runner a jail home; the user's settings, hooks and memory are not in it.
    if (userSetup && req.jailSpec)
      throw new BackendError('a Codex session with the host user\'s configuration cannot run in a jail', 'capability_denied')
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)
    // Codex has `--sandbox` flags but we haven't verified end-to-end that
    // every FS/shell tool is gated under read-only. Reject hosted-safe
    // until that audit lands — never fake safety.
    assertModeSupported(this.name, req.mode ?? 'byob', ['byob'],
      'codex hosted-safe requires verified --sandbox read-only audit')

    const tail = command.tail?.() ?? []
    // Codex config separates provider from model. A repeated codex/ is the harness, never a provider.
    const { provider: splitProvider, model: modelArg } = splitCodexModel(this.extractModel(req.model))
    const routerArgs = plainRouterArgs(this.extractModel(req.model))

    const args: string[] = [...command.head]
    // The provider is the Bridge's split of a model id; the model and effort are the row's controls, the resolver the Sandbox uses.
    if (splitProvider && splitProvider !== this.name) args.push('-c', `model_provider="${splitProvider}"`)
    const reasoningEffort = nativeReasoningControl(
      'codex',
      resolveRequestedReasoningEffort(req, session),
    )
    // Through the Router the model is the whole route (`plainRouterArgs`); the row's model control (`-m`, or the
    // turn's `model`) outranks a `-c model` setting, so it carries the route itself.
    const model = routerArgs.length > 0 ? this.extractModel(req.model) : modelArg
    const controls = resolveControls(CODEX_ROW, command.head[0] === 'exec' ? 'exec' : 'codex-app-server', {
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { effort: reasoningEffort } : {}),
    })
    const refused = controls.refused[0]
    if (refused) throw new BackendError(`codex: ${refused.detail}`, 'capability_denied')
    args.push(...controls.launch.args)

    if (command.resume) {
      args.splice(1, 0, 'resume', command.resume)
      // codex exec resume <id> [prompt]
    }

    // Session leases own native state; the account queue owns auth rotation.
    // Keep native state across turns, but regenerate MCP config and auth links.
    const mcpServers = resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true })
    const externalId = req.session_id ?? session?.externalId
    const nativeHome = !userSetup && this.opts.stateDir && externalId
      ? join(this.opts.stateDir, createHash('sha256').update(externalId).digest('hex'))
      : undefined
    const legacySession = nativeHome && session?.internalId && !existsSync(nativeHome)
    if (legacySession && mcpServers) {
      throw new BackendError(
        'Codex session has no retained native home; cannot attach MCP without losing its thread. ' +
        'Continue an existing no-MCP session without MCP, or start a new external session with retained context.',
        'parse_error',
      )
    }
    const authSourcePath = resolveCodexAuthPath()
    // Reject unsupported profile plans before copying auth or writing MCP
    // credentials into a synthetic CODEX_HOME.
    const provisioned = provisionProfileWorkspace(
      req,
      session,
      'codex',
      cwd,
      profileExecutionIdentity(req, session, 'codex', reasoningEffort),
    )
    const launchEnv = { ...process.env, ...provisioned.env }
    if (req.subscriptionAdmission) launchEnv.CODEX_HOME ??= launchEnv.HOME ? join(launchEnv.HOME, '.codex') : undefined
    // Codex's exec override and thread settings both take precedence over a materialized -c sandbox_mode.
    const readOnly = provisioned.flags.includes('sandbox_mode="read-only"')
    const rules = provisioned.codexRulesFile
    if (rules && (!readOnly || !req.jailSpec?.readConfine || !provisioned.workspacePlanDigest)) {
      provisioned.cleanup?.()
      throw new BackendError('Codex command denials require a read-only, confined turn', 'capability_denied')
    }
    if (args[0] === 'exec' && !readOnly) args.push('--dangerously-bypass-approvals-and-sandbox')
    // codex -c is last-wins: the Router route follows the split and profile flags.
    args.push(...provisioned.flags, ...routerArgs)
    // A profile run turns Codex apps and plugins off; the user's own session keeps what their terminal has.
    if (provisioned.receipt && !userSetup) args.push(...CODEX_DISABLED_FEATURE_ARGS)
    const nativeConfigFlags = codexConfigFlags(args)
    args.push(...tail)
    let codexHome: ReturnType<typeof materializeMcpServersForCodex>
    let jailHome: Awaited<ReturnType<typeof prepareCodexJailAuth>> | undefined
    const releaseState = (): void => {
      try { codexHome?.cleanup() } finally {
        try { jailHome?.cleanup() } finally {
          provisioned.cleanup?.()
        }
      }
    }
    // Only an unconfined file-backed ChatGPT turn can rotate the shared host credential. Its token is refreshed in the
    // queue first, so turns, and sessions that stay open, then run side by side: a runner that still refreshes re-reads
    // auth.json before it does (codex-rs login `refresh_token_with_reason`, 0.172.0). Codex exec prefers env API keys and
    // access tokens. A session on the user's own Codex home is one more of that user's terminals, which refresh alone.
    const refreshAuth = !userSetup && !req.jailSpec && authSourcePath && !hasCodexEnvAuth(launchEnv) && isCodexSubscriptionAuth(authSourcePath)
      ? async (turnSignal: AbortSignal): Promise<void> => {
        const release = await this.acquireAuthPreparation(turnSignal)
        try { await refreshExpiringCodexAuth(this.opts.bin, authSourcePath, req.execution?.timeoutMs ?? this.opts.timeoutMs, turnSignal) } finally { release() }
      } : undefined
    try {
      await refreshAuth?.(signal)
      codexHome = userSetup ? null : materializeMcpServersForCodex(
        mcpServers,
        authSourcePath,
        nativeHome && !legacySession
          ? ensurePrivateDataDirectory(nativeHome)
          : undefined,
      )
      // Refuse profile/API route overrides before canonical auth preparation may refresh an approved account.
      await admitNativeSubscription(req, { env: { ...launchEnv, ...(codexHome ? { CODEX_HOME: codexHome.homePath } : {}) },
        cwd: cwd ?? process.cwd(), model: req.model, flags: nativeConfigFlags, executor: this.spawner.executionEnvironment })
      if (req.jailSpec) {
        // Only canonical auth preparation can rotate the account. Access-only
        // jailed turns may run concurrently after their private seeds exist.
        const releasePreparation = await this.acquireAuthPreparation(signal)
        try {
          jailHome = await prepareCodexJailAuth(
            this.opts.bin,
            hasCodexEnvAuth(launchEnv) ? undefined : authSourcePath,
            codexHome ? join(codexHome.homePath, 'config.toml')
              : authSourcePath ? join(dirname(authSourcePath), 'config.toml') : undefined,
            req.execution?.timeoutMs ?? this.opts.timeoutMs,
            signal,
            req.jailSpec.readConfine === true,
            Boolean(codexHome),
          )
        } finally {
          releasePreparation()
        }
        if (req.jailSpec.readConfine) req.jailSpec.requireEnforcement = true
        // The standalone install links ~/.local/bin/codex through ~/.codex/packages/standalone/current, a hop the
        // PATH-derived binds miss (bwrap: execvp ~/.local/bin/codex ENOENT); declare the root as opencode does.
        registerJailReadable(req.jailSpec, join(homedir(), '.codex', 'packages'))
        // The jail seed has no refresh capability. File storage must win over
        // an account config that would otherwise select an unrelated keyring.
        args.splice(1, 0, '-c', 'cli_auth_credentials_store="file"')
        nativeConfigFlags.unshift('-c', 'cli_auth_credentials_store="file"')
      }
    } catch (error) {
      releaseState()
      throw error
    }

    // Seed only an access-only credential into the writable jail home. The
    // source account file is never mounted or promoted from agent-writable state.
    if (req.jailSpec && jailHome) {
      // A retained thread must resume with its own policy. Never seed a denial into another role's
      // writable native home, or import the operator's personal rules.
      const jailRel = rules ? '.codex-' + provisioned.workspacePlanDigest!.slice('sha256:'.length) : '.codex'
      req.jailSpec.authSources = [
        ...(req.jailSpec.authSources ?? []).filter((s) => s.envVar !== 'CODEX_HOME'),
        {
          source: jailHome.homePath,
          jailRel,
          mode: 'seed-writable',
          only: ['auth.json', 'config.toml'],
          envVar: 'CODEX_HOME',
        },
      ]
      if (rules) {
        req.jailSpec.authSources.push({
          source: dirname(rules),
          jailRel: join(jailRel, 'rules'),
          mode: 'seed-writable',
          only: [basename(rules)],
        })
      }
    }

    let spawned: Awaited<ReturnType<Spawner>>
    let invocation: NativeSubscriptionInvocation
    let capture: ReturnType<typeof retainedNativeCapture> | undefined
    try {
      signal.throwIfAborted()
      // RPC and exec JSONL name reroutes only. Request Codex core's matching
      // ServerModel events with native turn spans, on the child's separate stderr.
      const retained = command.head[0] === 'app-server'
      const observe = !launchEnv.RUST_LOG && !launchEnv.LOG_FORMAT
      const finalEnv = {
          ...launchEnv,
          ...(observe ? { RUST_LOG: 'error,codex_core::tasks=info,codex_core::session=info,opentelemetry_sdk=off,opentelemetry_otlp=off',
            ...(retained ? { LOG_FORMAT: 'json' } : {}) } : {}),
          ...(jailHome?.subscription ? {
            OPENAI_API_KEY: undefined,
            OPENAI_BASE_URL: undefined,
            CODEX_ACCESS_TOKEN: undefined,
            CODEX_API_KEY: undefined,
          } : {}),
          ...(codexHome ? { CODEX_HOME: codexHome.homePath } : {}),
        }
      invocation = { env: finalEnv, cwd: cwd ?? process.cwd(), model: req.model, args, flags: nativeConfigFlags,
        executor: this.spawner.executionEnvironment }
      await admitNativeSubscription(req, invocation)
      if (command.evidence && req.jailSpec && cwd && !session?.internalId)
        capture = retainedNativeCapture(command.evidence, req, cwd, 'codex', this.spawner, [])
      spawned = await (capture?.spawn ?? this.spawner)(this.opts.bin, args, {
        nativeStore: 'codex',
        signal,
        stdio: command.stdio,
        cwd,
        env: finalEnv,
        ...(observe ? { envPassthroughKeys: retained ? ['LOG_FORMAT', 'RUST_LOG'] : ['RUST_LOG'] } : {}),
        ...(externalId ? { sessionId: externalId } : {}),
        ...(req.jailSpec ? { jail: req.jailSpec } : {}),
        ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
        ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
        ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
      })
      // A custom spawner may settle after cancellation even if it ignores the
      // signal. Do not read a late child's output or report a normal stop.
      if (signal.aborted) {
        const outcome = await terminateSpawned(spawned)
        spawned.release()
        throw new BackendError(`Codex launch aborted during spawn; termination ${outcome}`, 'aborted')
      }
    } catch (error) {
      try { await capture?.close() } finally { releaseState() }
      throw error
    }
    const threadConfig = userSetup ? codexMcpThreadConfig(mcpServers) : undefined
    return { cwd, spawned, releaseState, invocation, readOnly, capture, controls: controls.calls.map(({ params }) => params as SessionControl), ...(refreshAuth ? { refreshAuth } : {}), ...(threadConfig ? { threadConfig } : {}) }
  }

  private async acquireAuthPreparation(signal: AbortSignal): Promise<() => void> {
    const prior = this.authPreparationTail
    let release!: () => void
    const own = new Promise<void>((resolve) => { release = resolve })
    this.authPreparationTail = prior.then(() => own)
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([
        prior,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new BackendError('Codex account preparation aborted while queued', 'aborted'))
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
        }),
      ])
      if (signal.aborted) throw new BackendError('Codex account preparation aborted while queued', 'aborted')
      return release
    } catch (error) {
      release()
      throw error
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  private extractModel(fullModel: string): string | null {
    if (!fullModel.toLowerCase().startsWith('codex/')) return null
    return fullModel.slice('codex/'.length) || null
  }
}

function codexTransferChatRequest(request: ContextTransferRequest): ChatRequest {
  const cwd = request.workspace?.cwd
  if (!cwd) throw new BackendError('Codex native context import requires an explicit existing host workspace cwd', 'capability_denied')
  return {
    model: contextTransferRoute(request),
    messages: [], agent_profile: request.profile, session_id: request.plan.destination.sessionId,
    cwd: workspaceCwdPathForBase(cwd, 'host', 'Codex context transfer'), mode: 'byob',
  }
}

/** Preserve nested model ids while separating the provider; default omits only the model override. */
export function splitCodexModel(
  remainder: string | null,
): { provider: string | null; model: string | null } {
  if (!remainder) return { provider: null, model: null }
  const slash = remainder.indexOf('/')
  const provider = slash > 0 ? remainder.slice(0, slash) : null
  const model = slash > 0 ? remainder.slice(slash + 1) : remainder
  return { provider, model: model.toLowerCase() === 'default' ? null : model }
}

/**
 * CODEX_TANGLE_ROUTER_URL sends the whole provider-qualified slug through the Router's responses API
 * (it authorizes `zai/glm-5.3`, not `glm-5.3`). Codex reads TANGLE_API_KEY through env_key and fails
 * the turn when it is unset, so the key never reaches argv; `tangle-router` avoids reserved ids such as openai.
 */
function plainRouterArgs(route: string | null): string[] {
  const url = process.env.CODEX_TANGLE_ROUTER_URL?.trim()
  if (!url) return []
  if (!route?.includes('/')) throw new BackendError('CODEX_TANGLE_ROUTER_URL needs a codex/<provider>/<model> route', 'not_configured')
  const table = `name = "Tangle Router", base_url = ${JSON.stringify(validateUpstreamBaseUrl(url, 'codex/tangle-router'))}, `
    + 'env_key = "TANGLE_API_KEY", wire_api = "responses", requires_openai_auth = false'
  return ['-c', `model_providers.tangle-router = { ${table} }`, '-c', 'model_provider = "tangle-router"', '-c', `model = ${JSON.stringify(route)}`]
}

/**
 * Path to the user's persistent codex auth.json. cli-bridge points
 * codex at a synthetic CODEX_HOME for MCP passthrough, but the spawned
 * codex still needs to authenticate as the operator. Honors a
 * `CODEX_HOME` already set on cli-bridge's env so admins can pin a
 * custom location. Falls back to `$HOME/.codex/auth.json` which is
 * where `codex login` writes by default.
 */
function resolveCodexAuthPath(): string | undefined {
  const home = process.env.CODEX_HOME ?? (process.env.HOME ? join(process.env.HOME, '.codex') : undefined)
  return home ? join(home, 'auth.json') : undefined
}

/** Preserve only native structured error discriminants and provider JSON; prose never grants authority. */
export function codexFailureReason(ev: Record<string, unknown>): BackendFailureReason {
  const message = firstString(ev.message) ?? 'codex error'
  const codexCode = codexErrorDiscriminant(ev.codex_error_info)
  const variant = codexErrorVariantPayload(ev.codex_error_info)
  const provider = providerErrorBody(message)
  const providerCode = firstString(provider?.body.type, provider?.body.code)
  // `other` is codex declining to classify, so it must not outrank a code the
  // provider did state: 20 of the 983 recorded refusals are a malformed request
  // whose body names `invalid_request_error` under an `other` discriminant. It
  // still beats nothing when the body names no code either.
  const relayed = codexCode === CODEX_UNCLASSIFIED
    ? relayableCode(providerCode) ?? relayableCode(codexCode)
    : relayableCode(codexCode) ?? relayableCode(providerCode)
  // Both structured channels, and only those: the variant payload's own
  // `http_status_code` (429 on every recorded rate-limit refusal) and the status
  // the provider's wrapper states beside its body (400 on the recorded malformed
  // requests). Codex also names a status in prose on 139 of the 983, and that one
  // is left alone — agent-runtime already reads a status out of message text, and
  // a second scraper here would only disagree with it.
  const status = httpStatus(variant?.http_status_code) ?? httpStatus(provider?.status)
  return {
    message,
    type: relayed ?? 'upstream',
    ...(status === undefined ? {} : { status }),
  }
}

/**
 * A code the bridge may relay as its own failure type, or undefined.
 *
 * The relay channel is shared with the bridge's own taxonomy: the route answers
 * 504 for `timeout` and 502 for everything else, and agent-runtime treats
 * `parse_error`, `not_configured` and `capability_denied` as never-retry. The
 * text on this channel comes from a provider, so a body that quotes one of those
 * words would otherwise decide the bridge's status and the caller's retry.
 * Refusing the collision costs only the code — the CLI's own words still reach
 * the caller in `message`.
 */
function relayableCode(code: string | undefined): string | undefined {
  return code === undefined || BRIDGE_RESERVED_FAILURE_CODES.has(code) ? undefined : code
}

/** A status a provider actually stated, within the range HTTP defines. */
function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined
}

/**
 * Translate Codex's native token classes into the bridge's canonical receipt.
 * Codex's `input_tokens` is the whole prompt total and `cached_input_tokens`
 * is the portion served from its prompt cache; Runtime charges
 * `input - cacheRead + output`, so dropping the split charged the cached
 * prefix in full (measured 2026-09-09: 81-99% of every prompt, up to 19.1 M
 * tokens/hour against a 32 M pool — #208). Emit nothing for a class Codex did
 * not report; never infer zero.
 */
function normalizeCodexUsage(raw: unknown): ChatDelta['usage'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const usage = raw as {
    input_tokens?: unknown
    cached_input_tokens?: unknown
    cache_write_input_tokens?: unknown
    output_tokens?: unknown
    reasoning_output_tokens?: unknown
  }
  const tokenCount = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  const input = tokenCount(usage.input_tokens)
  const cacheRead = tokenCount(usage.cached_input_tokens)
  const cacheWrite = tokenCount(usage.cache_write_input_tokens)
  const output = tokenCount(usage.output_tokens)
  const reasoning = tokenCount(usage.reasoning_output_tokens)
  const fresh = input !== undefined && cacheRead !== undefined && input >= cacheRead
    ? input - cacheRead
    : undefined
  if (
    input === undefined && cacheRead === undefined && cacheWrite === undefined
    && output === undefined && reasoning === undefined
  ) return undefined
  return {
    estimated: false,
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(fresh !== undefined ? { fresh_input_tokens: fresh } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_input_tokens: cacheWrite } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(reasoning !== undefined ? { reasoning_output_tokens: reasoning } : {}),
  }
}

/** Codex's own discriminant for a failure it did not classify. */
const CODEX_UNCLASSIFIED = 'other'

/**
 * The `CodexErrorInfo` variant codex named, from either form it serializes.
 *
 * A unit variant is a bare string (`server_overloaded`, `usage_limit_exceeded`,
 * `unauthorized`, `other`); a variant that carries data is a single-key object,
 * and the 429 codex reports after exhausting its retries is
 * `{"response_too_many_failed_attempts":{"http_status_code":429}}` — no `type`
 * and no `code` field, so reading only those lost the most common classified
 * refusal in the recordings (309 of 983).
 */
function codexErrorDiscriminant(value: unknown): string | undefined {
  const bare = firstString(value)
  if (bare !== undefined) return bare
  const info = asRecord(value)
  if (!info) return undefined
  const named = firstString(info.type, info.code)
  if (named !== undefined) return named
  const keys = Object.keys(info)
  return keys.length === 1 ? keys[0] : undefined
}

/**
 * The fields a data-carrying `CodexErrorInfo` variant holds.
 *
 * They sit one level UNDER the variant key, which is the same nesting
 * {@link codexErrorDiscriminant} reads the key from — every field a caller wants
 * from this channel has to come through here, or it reads a shape serde never
 * writes. A unit variant is a bare string and carries no fields at all.
 */
function codexErrorVariantPayload(value: unknown): Record<string, unknown> | null {
  const info = asRecord(value)
  if (!info) return null
  const keys = Object.keys(info)
  return keys.length === 1 ? asRecord(info[keys[0]!]) : null
}

/**
 * The provider's own error body, quoted inside a codex message, with the status
 * its wrapper states beside it.
 *
 * Codex wraps it in its own prose (`unexpected status 400, url: …, cf-ray: …:
 * <body>`), and the prose continues after it on some paths, so the body is read
 * as a balanced object rather than as the tail of the string. Each `{` is tried
 * in turn because the prose before it may itself contain a brace; the attempt
 * count is bounded so a message full of braces cannot become quadratic.
 *
 * A codex message also quotes tool output and assistant text, so a parseable
 * object is not yet a provider error: the candidate must carry an `error` object
 * or name its own class beside a message. Without that test, a tool call echoed
 * into the prose supplied the code the bridge relayed.
 */
function providerErrorBody(
  message: string,
): { body: Record<string, unknown>; status: unknown } | null {
  let attempts = 0
  for (let at = message.indexOf('{'); at !== -1 && attempts < 8; at = message.indexOf('{', at + 1)) {
    attempts += 1
    const candidate = balancedObjectAt(message, at)
    if (candidate === null) continue
    let parsed: unknown
    try { parsed = JSON.parse(candidate) } catch { continue }
    const wrapper = asRecord(parsed)
    if (!wrapper) continue
    // `{"error":{…},"status":400}` is the wrapper the provider sends; a bare body is
    // also accepted, and then the wrapper IS the body.
    const nested = asRecord(wrapper.error)
    const body = nested ?? wrapper
    const namesItsOwnClass = firstString(body.type, body.code) !== undefined
      && typeof body.message === 'string'
    if (nested === null && !namesItsOwnClass) continue
    return { body, status: wrapper.status }
  }
  return null
}

/** The `{…}` span starting at `from`, or null when it never closes. String-aware. */
function balancedObjectAt(text: string, from: number): string | null {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(from, i + 1)
    }
  }
  return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * Item types that carry tool activity rather than assistant text.
 * `codex exec --json` reports each tool invocation as an `item.started`
 * and then an `item.completed` whose `item.type` names the tool class:
 *   command_execution — {command, aggregated_output, exit_code, status}
 *   mcp_tool_call     — {server, tool, arguments?, result?, error?, status}
 *   web_search        — {query, results?}
 *   file_change       — {changes:[{path,kind}], status}
 * These must surface as ChatDelta.tool_calls (not flattened to text):
 * downstream consumers audit tool usage per call — a treatment gate
 * cannot distinguish "agent never searched" from "stream dropped the
 * call" unless the call is a first-class delta.
 */
function extractToolCall(
  item: Record<string, unknown> | null,
): { id: string; name: string; arguments: string } | null {
  if (!item) return null
  const itemType = String(item.type ?? '')
  const id = String(item.id ?? '')
  switch (itemType) {
    case 'command_execution':
      return {
        id,
        name: 'bash',
        arguments: JSON.stringify({ command: item.command ?? '' }),
      }
    case 'mcp_tool_call': {
      const server = String(item.server ?? '')
      const tool = String(item.tool ?? '')
      if (!server && !tool) return null
      // Matches the MCP convention consumers key on: <server>_<tool>.
      const name = server && tool ? `${server}_${tool}` : server || tool
      return { id, name, arguments: codexMcpArguments(item.arguments) }
    }
    case 'web_search':
      return {
        id,
        name: 'websearch',
        arguments: JSON.stringify({ query: item.query ?? '' }),
      }
    case 'file_change':
      return {
        id,
        name: 'apply_patch',
        arguments: JSON.stringify({ changes: codexFileChanges(item.changes) }),
      }
    default:
      return null
  }
}

/**
 * Pull any message-shaped text out of a codex event. Intentionally
 * permissive — codex's field naming has drifted across versions, and
 * we'd rather capture text from a slightly-wrong shape than silently
 * drop it.
 */
function extractText(ev: Record<string, unknown>): string | undefined {
  const [message, item, delta] = [asRecord(ev.message), asRecord(ev.item), asRecord(ev.delta)]
  return firstString(ev.text, ev.content, message?.text, message?.content, item?.text, item?.content, delta?.text, delta?.content)
}

/** `codex exec --json` renders ModelReroute as an error item (exec/src/event_processor_with_jsonl_output.rs). */
function reroutedModel(ev: Record<string, unknown>): string | undefined {
  const item = ev.type === 'item.completed' ? asRecord(ev.item) : null
  if (item?.type !== 'error' || typeof item.message !== 'string') return undefined
  return /^model rerouted: \S+ -> (\S+) \([^)]*\)$/u.exec(item.message)?.[1]
}

/** Forward only effective native configuration selectors to the read-only app-server. */
function codexConfigFlags(args: readonly string[]): string[] {
  const result: string[] = []
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!
    if (['-c', '--config', '-p', '--profile', '--enable', '--disable'].includes(flag)) {
      const value = args[++index]
      if (value === undefined) throw new Error('Codex native configuration selector has no value')
      result.push(flag === '-p' ? '--profile' : flag, value)
    } else if (/^--(?:config|profile|enable|disable)=/u.test(flag)) result.push(flag)
  }
  return result
}
