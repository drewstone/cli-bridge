/**
 * Claude Code backend — spawns `claude -p` with stream-json I/O and
 * translates the stream to OpenAI-shaped chat deltas.
 *
 * Model id scheme: `claude/<model>` where `<model>` is passed to
 * `claude --model <model>`. Claude Code accepts the short aliases
 * (`sonnet`, `opus`, `haiku`) and the fully-qualified Anthropic
 * version ids. A bare `claude` with no model defaults to sonnet.
 *
 * Session resume:
 *   - External `session_id` maps (via SessionStore) to Claude's
 *     internal conversation uuid captured from the `system:init` event.
 *   - When we have an internal id, we pass `--resume <id>` so Claude
 *     loads prior transcript + context.
 *
 * Why a claude SEPARATE harness and not unified with claudish: Claude
 * Code with its native Anthropic endpoint has different guarantees than
 * Claude Code bent toward a third-party brain. Keeping them on separate
 * model-id prefixes makes the choice explicit at call time.
 */

import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createPrivateTemporaryRoot } from '../runtime/private-temporary.js'
import type { Backend, ChatDelta, ChatRequest, BackendHealth } from './types.js'
import { versionHealth } from './health.js'
import { BackendError, JSON_MODE_DIRECTIVE, wantsJsonObject } from './types.js'
import { ModeNotSupportedError, type BridgeMode } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import {
  admitNativeSubscription,
  contextTransferRoute,
  resolveAgentProfile,
  profileExecutionIdentity,
  provisionProfileWorkspace,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import {
  buildMcpAllowList,
  writeMcpConfigFile,
  resolveMcpServers,
  type MaterializedMcpConfig,
} from './profile-mcp.js'
import {
  renderLocalHarnessProfilePreamble,
} from './profile-prompt.js'
import { contentToText, encodeMessages, toolResult } from './content.js'
import { registerJailReadable } from '../jail/index.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertSuccessfulHarnessExit, readProcessLines, waitForHarnessExit } from './process-lines.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { writeStdinPayload } from './stdin-payload.js'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { resolveControls } from '@tangle-network/cli-agent-registry/harness-contracts/controls'
import { claudeUserMessage } from '@tangle-network/sdk-cli-runner/wire/claude-stream'
import type { EncodedInput } from '@tangle-network/sdk-cli-runner/wire/content'
import { terminateSpawned } from '../executors/process-tree.js'
import { chatContinuing, runnerDelta, type RunnerWatch } from './runner-continuation.js'
import { codexExecOutputSchema } from './codex.js'
import { nativeReasoningControl, workspaceCwdPathForBase, type ContextTransferRequest } from '@tangle-network/agent-interface'
import { assertWorkspacePlanSupported, HARNESS_LAUNCH_MATERIALIZE_OPTIONS, materializeProfile } from '@tangle-network/agent-profile-materialize'
import { withResolvedResources } from '../profile-resources.js'
import {
  CLAUDE_NATIVE_IMPORT_SINCE,
  ClaudeContextTransfer,
  claudeConfigDir,
  validateClaudeContextTransfer,
} from './claude-context-transfer.js'
import { nativeImportVersion } from './native-import-version.js'
import type { PreparedContextTransfer } from './types.js'

interface ClaudeStreamInit {
  type: 'system'
  subtype: 'init'
  session_id: string
  model?: string
}
interface ClaudeStreamAssistant {
  type: 'assistant'
  isApiErrorMessage?: boolean
  message: {
    model?: string
    id: string
    content: Array<
      | { type: 'text'; text: string }
      | { type: 'tool_use'; id: string; name: string; input: unknown }
    >
    stop_reason?: string | null
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  session_id?: string
}
interface ClaudeStreamResult {
  type: 'result'
  subtype: string
  session_id: string
  is_error?: boolean
  result?: string
  /** Present when `claude --json-schema` constrained the turn. The analyst parses this value. */
  structured_output?: unknown
  /** The main conversation's responses alone. */
  usage?: ClaudeNativeUsage
  /** Every model call of the turn, a subagent's included, by model. Older CLIs omit it. */
  model_usage_since_last_result?: Record<string, {
    inputTokens?: number
    cacheCreationInputTokens?: number
    cacheReadInputTokens?: number
    outputTokens?: number
  }>
  total_cost_usd?: number
}
type ClaudeStreamLine = ClaudeStreamInit | ClaudeStreamAssistant | ClaudeStreamResult | { type: string }

/**
 * Claude Code's native receipt is not OpenAI usage: `input_tokens` is fresh
 * input, while cache reads and writes live in their own fields.
 */
export interface ClaudeNativeUsage {
  input_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  output_tokens?: number
}

const MAX_UPSTREAM_ERROR_DETAIL_CHARS = 512
export const CLAUDE_ARGV_LIMIT_BYTES = 120 * 1024
/** What Claude's wire carries itself, from its registry row: images as base64. */
const CLAUDE_ROW: HarnessRow = HARNESS_ROWS['claude-code']
const CLAUDE_CONTENT = CLAUDE_ROW.content

/**
 * The resolved control arguments, each within the kernel's single-argument limit. A system prompt over it rides
 * Claude's `-file` form of the same flag; an output schema over it is refused, since Claude has no file form for it.
 */
function claudeArgvFit(args: readonly string[], promptFile?: (kind: 'system' | 'append', text: string) => string): string[] {
  const fitted: string[] = []
  for (let at = 0; at < args.length; at++) {
    const flag = args[at]!
    const value = args[at + 1]
    const oversized = value !== undefined && Buffer.byteLength(value, 'utf8') > CLAUDE_ARGV_LIMIT_BYTES
    if (oversized && (flag === '--system-prompt' || flag === '--append-system-prompt')) {
      if (!promptFile) throw new BackendError('Claude needs a launch directory for large system instructions', 'not_configured')
      fitted.push(`${flag}-file`, promptFile(flag === '--system-prompt' ? 'system' : 'append', value))
      at++
    } else if (oversized) {
      throw new BackendError(flag === '--json-schema' ? 'Claude findings schema exceeds the argument limit' : `Claude ${flag} exceeds the argument limit`, 'not_configured')
    } else fitted.push(flag)
  }
  return fitted
}

/** Claude Code computes this amount locally from token prices, not a billing receipt.
 * https://code.claude.com/docs/en/costs#using-the-usage-command */
function claudeResultUsage(result: ClaudeStreamResult): NonNullable<ChatDelta['usage']> | undefined {
  const usage = normalizeClaudeUsage(claudeTurnUsage(result))
  const cost = result.total_cost_usd
  const estimate = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined
  if (!usage && estimate === undefined) return undefined
  return { ...usage, cost_known: false, ...(estimate === undefined ? {} : {
    estimated_cost: estimate, cost_provenance: 'catalog-estimate', cost_scope: 'total',
  }) }
}

/** The whole turn's tokens. A class one model did not report leaves that class unknown for the turn. */
function claudeTurnUsage(result: ClaudeStreamResult): ClaudeNativeUsage | undefined {
  const models = Object.values(result.model_usage_since_last_result ?? {})
  if (models.length === 0) return result.usage
  const sum = (field: keyof (typeof models)[number]): number | undefined => {
    const counts = models.map((model) => tokenCount(model[field]))
    return counts.every((count) => count !== undefined) ? sumTokenCounts(...counts) : undefined
  }
  return {
    input_tokens: sum('inputTokens'),
    cache_creation_input_tokens: sum('cacheCreationInputTokens'),
    cache_read_input_tokens: sum('cacheReadInputTokens'),
    output_tokens: sum('outputTokens'),
  }
}

/**
 * Translate Claude Code's native token classes into the bridge's canonical
 * receipt. The wire's `input_tokens` is the whole prompt total, not just fresh
 * input. When Claude omits, invalidates, or overflows part of its cache split,
 * preserve the named classes but do not invent a total.
 */
export function normalizeClaudeUsage(usage: ClaudeNativeUsage | undefined): NonNullable<ChatDelta['usage']> | undefined {
  if (!usage) return undefined

  const freshInput = tokenCount(usage.input_tokens)
  const cacheRead = tokenCount(usage.cache_read_input_tokens)
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens)
  const output = tokenCount(usage.output_tokens)
  const promptTokens =
    freshInput !== undefined && cacheRead !== undefined && cacheWrite !== undefined
      ? sumTokenCounts(freshInput, cacheRead, cacheWrite)
      : undefined

  if (
    promptTokens === undefined
    && freshInput === undefined
    && cacheRead === undefined
    && cacheWrite === undefined
    && output === undefined
  ) return undefined

  return {
    estimated: false,
    ...(promptTokens !== undefined ? { input_tokens: promptTokens } : {}),
    ...(freshInput !== undefined ? { fresh_input_tokens: freshInput } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_input_tokens: cacheWrite } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
  }
}

function tokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function sumTokenCounts(...values: number[]): number | undefined {
  const total = values.reduce((sum, value) => sum + value, 0)
  return Number.isSafeInteger(total) ? total : undefined
}

export function sanitizeUpstreamErrorDetail(detail: string | undefined): string {
  const fallback = 'provider returned an error result'
  if (!detail) return fallback

  // Provider messages are useful diagnostics, but they are untrusted output:
  // keep one bounded printable line and remove common credential shapes.
  const sanitized = detail
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]+/gu, ' ')
    .replace(/\b(Bearer\s+)[^\s,;]+/giu, '$1<redacted>')
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}\b/gu, '<redacted>')
    .replace(/\s+/gu, ' ')
    .trim()

  return (sanitized || fallback).slice(0, MAX_UPSTREAM_ERROR_DETAIL_CHARS)
}

/**
 * The settings layers every bridged Claude turn loads.
 *
 * Leaving out `user` drops the host operator's `~/.claude` layer: its CLAUDE.md
 * and everything that file imports, user skills, commands, subagents, rules,
 * output style, enabled plugins, hooks and user-scope MCP servers. On
 * 2026-10-14 a profile run on beelink2 loaded the host CLAUDE.md and called the
 * host's own `operate` skill through this layer. `project` and `local` stay, so
 * the workspace's CLAUDE.md and `.claude/` files still load. The profile adds
 * its instructions through the native prompt and its controls through `--settings`.
 *
 * `--bare` also drops this layer, but it never reads OAuth credentials or the
 * keychain, which would sign every subscription seat out. This flag leaves auth
 * alone: the Linux credentials file, the macOS keychain and
 * `CLAUDE_CODE_OAUTH_TOKEN` keep working. Measured against Claude Code 2.1.299
 * by tests/claude-host-isolation.real.test.ts.
 */
export const CLAUDE_SETTING_SOURCE_FLAGS = ['--setting-sources', 'project,local'] as const

/**
 * The layers of a session with `hostConfiguration: 'user'`: the ones the user's own terminal loads. The `user`
 * layer brings back exactly what the list above names, for one person's loopback Bridge (config.ts
 * `HostConfiguration`). Such a launch also drops `--strict-mcp-config`, so user-scope, local-scope and workspace
 * `.mcp.json` servers join the caller's set, and leaves auto-memory on.
 */
export const CLAUDE_USER_SETTING_SOURCE_FLAGS = ['--setting-sources', 'user,project,local'] as const

/**
 * The calling Claude Code session's identity. A bridge launched from inside a
 * Claude Code session (`tangle graph run` in a terminal agent) inherits these,
 * and a nested claude that sees them attaches to the parent's messaging socket.
 * Auth and config variables are not in this list and still pass.
 */
const PARENT_SESSION_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_PID',
] as const

export interface ClaudeBackendOptions {
  bin: string
  timeoutMs: number
  /** Harness name that claims the <harness>/* prefix. Default 'claude'. */
  harness?: string
  /**
   * If set, the Claude Code subprocess is spawned with
   * ANTHROPIC_BASE_URL=<this value>. Used by the `claudish` harness to
   * aim Claude Code at a local claudish proxy so the workflow runs over
   * a different model backend.
   */
  anthropicBaseUrl?: string | null
  /** Subprocess spawner; defaults to the host executor. */
  spawner?: Spawner
}

export class ClaudeBackend implements Backend {
  readonly name: string
  readonly defaultExecutionTimeoutMs: number
  protected readonly bin: string
  private readonly anthropicBaseUrl: string | null
  private readonly prefix: string
  protected readonly spawner: Spawner
  private installedVersion: string | undefined
  private nativeImportProtocolQualified = false

  constructor(opts: ClaudeBackendOptions) {
    this.name = opts.harness ?? 'claude'
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.bin = opts.bin
    this.anthropicBaseUrl = opts.anthropicBaseUrl ?? null
    this.prefix = `${this.name}/`
    this.spawner = opts.spawner ?? scopedHostSpawner
  }

  matches(model: string): boolean {
    const m = model.toLowerCase()
    return m === this.name || m.startsWith(this.prefix)
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    const health = await versionHealth(this.name, this.bin, this.spawner, this.anthropicBaseUrl ? `via ${this.anthropicBaseUrl}` : undefined, signal)
    this.installedVersion = health.version
    this.nativeImportProtocolQualified = health.state === 'ready' && nativeImportVersion(health.version, CLAUDE_NATIVE_IMPORT_SINCE) !== undefined
    return health
  }

  contextTransferAvailable(): boolean {
    return this.nativeImportProtocolQualified && claudeConfigDir() !== undefined
  }

  validateContextTransfer(request: ContextTransferRequest): void {
    if (!claudeConfigDir()) {
      throw new BackendError('Claude Code native context import requires HOME or CLAUDE_CONFIG_DIR', 'capability_denied')
    }
    const profile = validateClaudeContextTransfer(request)
    const req = claudeTransferChatRequest(request)
    const variant = nativeReasoningControl('claude-code', resolveRequestedReasoningEffort(req, null))
    profileExecutionIdentity(req, null, 'claude-code', variant)
    assertWorkspacePlanSupported(materializeProfile(withResolvedResources(profile), 'claude-code', { ...HARNESS_LAUNCH_MATERIALIZE_OPTIONS['claude-code'], skip: ['mcp'] }))
  }

  async prepareContextTransfer(
    request: ContextTransferRequest,
    _environmentId: string,
    signal: AbortSignal,
  ): Promise<PreparedContextTransfer> {
    this.validateContextTransfer(request)
    const installed = nativeImportVersion(this.installedVersion, CLAUDE_NATIVE_IMPORT_SINCE)
    const configDir = claudeConfigDir()
    if (!this.contextTransferAvailable() || !installed || !configDir) {
      throw new BackendError(
        `installed Claude Code cannot take imported history (installed: ${this.installedVersion ?? 'unknown'}; needs ${CLAUDE_NATIVE_IMPORT_SINCE} or a later release of that major version)`,
        'capability_denied',
      )
    }
    const req = claudeTransferChatRequest(request)
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd)
    const variant = nativeReasoningControl('claude-code', resolveRequestedReasoningEffort(req, null))
    const provisioned = provisionProfileWorkspace(req, null, 'claude-code', cwd, profileExecutionIdentity(req, null, 'claude-code', variant))
    try {
      signal.throwIfAborted()
      return new ClaudeContextTransfer({
        cwd: cwd ?? req.cwd ?? process.cwd(),
        request,
        version: installed,
        configDir,
        receipt: provisioned.receipt,
        release: () => { provisioned.cleanup?.() },
      })
    } catch (error) {
      provisioned.cleanup?.()
      throw error
    }
  }

  /** Both one-shot and retained execution own these files until the process settles. */
  protected prepareLaunch(req: ChatRequest, session: SessionRecord | null, cwd: string | undefined) {
    const effort = nativeReasoningControl('claude-code', resolveRequestedReasoningEffort(req, session))
    const profile = provisionProfileWorkspace(req, session, 'claude-code', cwd,
      profileExecutionIdentity(req, session, 'claude-code', effort))
    let mcp: MaterializedMcpConfig | null = null
    let prompts: ReturnType<typeof createPrivateTemporaryRoot> | undefined
    const cleanup = () => {
      try { mcp?.cleanup() } finally {
        try { prompts?.cleanup() } finally { profile.cleanup?.() }
      }
    }
    const promptFile = (kind: 'system' | 'append', text: string): string => {
      if (!prompts) {
        prompts = createPrivateTemporaryRoot(tmpdir(), '.cli-bridge-claude-prompt-')
        registerJailReadable(req.jailSpec, prompts.path)
      }
      const path = join(prompts.path, kind + '.md')
      writeFileSync(path, text, { mode: 0o600, flag: 'wx' })
      return path
    }
    try {
      mcp = writeMcpConfigFile(resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true }), req.session_id)
      if (mcp) registerJailReadable(req.jailSpec, dirname(mcp.configPath))
      return { profile, mcp, promptFile, cleanup }
    } catch (error) {
      cleanup()
      throw error
    }
  }

  /** One turn; it continues once in the same native session when its runner dies (see `chatContinuing`). */
  chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    return chatContinuing(this, req, session, signal)
  }

  /** One runner process; `session.internalId` resumes with `--resume <id>`. */
  async *runRunner(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
    watch: RunnerWatch,
  ): AsyncIterable<ChatDelta> {
    const mode: BridgeMode = req.mode ?? 'byob'
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)

    // hosted-sandboxed requires the sandbox launcher which is a separate
    // code path (src/sandbox.ts, not yet landed). Fail loud until that's
    // wired up so we never quietly run untrusted prompts on the bare VM.
    if (mode === 'hosted-sandboxed') {
      throw new ModeNotSupportedError(
        this.name,
        mode,
        'sandbox launcher not yet wired — use byob or hosted-safe',
      )
    }

    // Two transport modes for sending the user message to claude-code-cli:
    //
    //   1. `-p <text>` ARGV — claude-code's "single-shot text" mode.
    //      Single non-interactive turn. Forced to produce an output
    //      and exit. PREFERRED.
    //
    //   2. `--input-format stream-json` STDIN — claude-code's
    //      "interactive agent loop" mode. FALLBACK only, used when
    //      the user text overflows the argv-per-string limit.
    //
    // We use argv when the user-message string fits the kernel's
    // per-arg limit (MAX_ARG_STRLEN = 128 KiB). Fall back to stdin
    // when it overflows. System content (agent profile preamble,
    // JSON-mode directive, etc.) goes through --append-system-prompt
    // regardless of which user-message transport is chosen — see
    // buildArgs/composeStdinInput.
    const launch = this.prepareLaunch(req, session, cwd)
    try {
    const provisioned = launch.profile
    const stdinInput = this.composeStdinInput(req, session)
    const userText = stdinInput.text
    // An image reaches Claude only as a stream-json block, so a turn that carries one goes through stdin.
    const userFitsInArgv = stdinInput.blocks.every((block) => block.type === 'text')
      && Buffer.byteLength(userText, 'utf8') <= CLAUDE_ARGV_LIMIT_BYTES
    const findingsSchema = codexExecOutputSchema(req)
    const args = this.buildArgs(req, session, mode, launch.mcp, {
      userTextForArgv: userFitsInArgv ? userText : undefined,
      profilePrompt: provisioned, promptFile: launch.promptFile,
    })

    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    // Resume reads the same directory the importer wrote. A caller that already
    // named CLAUDE_CONFIG_DIR keeps it; otherwise the child uses ~/.claude.
    // A jailed child keeps its jail home's store: the host's would leave the
    // jail's session files and private MCP material outside its root.
    if (!childEnv.CLAUDE_CONFIG_DIR && !req.jailSpec) {
      const configDir = claudeConfigDir(childEnv)
      if (configDir) childEnv.CLAUDE_CONFIG_DIR = configDir
    }
    for (const key of PARENT_SESSION_ENV_KEYS) delete childEnv[key]
    if (this.anthropicBaseUrl) {
      childEnv.ANTHROPIC_BASE_URL = this.anthropicBaseUrl
    }

    // Argv mode: stdin is ignored. Stdin mode: stdin is piped (we
    // write the NDJSON payload below). The split here matches the
    // contract claude-code-cli expects for each --input-format.
    Object.assign(childEnv, provisioned.env)
    // Auto-memory lives in the host user's `~/.claude/projects/<cwd>/memory`
    // and is injected whatever `--setting-sources` says, so notes the host, or
    // an earlier profile in the same directory, wrote there would reach every
    // later turn. Set after the plan env: it is host state, never profile input.
    childEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    args.push(...provisioned.flags)
    await admitNativeSubscription(req, { env: childEnv, args, flags: args,
      cwd: cwd ?? process.cwd(), model: req.model, executor: this.spawner.executionEnvironment })
    const spawned = await this.spawner(this.bin, args, {
      ...(this.name === 'claude-code' ? { nativeStore: 'claude-code' as const } : {}),
      signal,
      stdio: userFitsInArgv ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      cwd,
      env: childEnv,
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
    })
    const child = spawned.child
    const releaseSpawner = spawned.release
    const nativeStore = spawned.effectiveNativeStore ? { effective_native_store: spawned.effectiveNativeStore } : {}

    // The spawner registers a synchronous 'error' listener so the spawn
    // failure event doesn't crash the process before our own listener
    // can attach. We consult the captured value here (and double-attach
    // for safety against future spawner refactors).
    let spawnErrorMessage = ''
    child.on('error', (err) => { spawnErrorMessage = err.message })
    const earlySpawnError = spawned.spawnError?.()
    if (earlySpawnError) spawnErrorMessage = earlySpawnError.message

    // Tear down the whole process group (claude + every MCP/tool fork
    // it owns). See backends/opencode.ts for rationale.
    const onAbort = (): void => { void terminateSpawned(spawned) }
    signal.addEventListener('abort', onAbort, { once: true })

    let emittedAnyToolCall = false
    const toolNames = new Map<string, string>() // tool_use id -> name, for the tool_result that answers it
    try {
      if (child.pid !== undefined) {
        watch.pid = child.pid
        yield runnerDelta(this.name, child.pid, spawned, mode, cwd, req)
      }
      let internalSessionId: string | undefined
      let terminal: ClaudeStreamResult | undefined
      const observations = new Set<string>()
      let sawError: string | undefined, apiError = ''
      let usage: ChatDelta['usage']
      const stderr = new BoundedDiagnosticBuffer()
      child.stderr?.on('data', (b) => { stderr.append(b) })

      if (spawnErrorMessage) {
        throw new BackendError(`claude spawn failed: ${spawnErrorMessage}`, 'upstream')
      }
      if (!child.stdout) {
        throw new BackendError('claude subprocess has no stdout pipe', 'upstream')
      }

      // Stdin-mode fallback path: write the NDJSON-framed user
      // message and close stdin so claude sees EOF. Argv-mode (the
      // default fast path) carries the user text via `-p <text>` and
      // child.stdin is 'ignore'.
      if (!userFitsInArgv) {
        if (!child.stdin) {
          throw new BackendError('claude subprocess has no stdin pipe', 'upstream')
        }
        const writeResult = await writeStdinPayload(child.stdin, [{ role: 'user', content: claudeUserMessage(stdinInput.blocks) }], { format: 'raw' })
        if (!writeResult.ok) {
          throw new BackendError(`claude stdin write failed: ${writeResult.error}`, 'upstream')
        }
      }
      // Mirrors kimi/opencode (commits 9691568 / 20023c2): without a
      // keepalive heartbeat, an upstream proxy can drop the SSE socket
      // during long internal-think pauses when claude-code emits no
      // stdout for >30s (stream-json is buffered). The progress event
      // becomes a `keepalive` ChatDelta that the SSE writer renders as
      // a numbered keepalive frame.
      const progressIntervalMs = Math.max(10, Number(process.env.CLAUDE_PROGRESS_MS ?? 30_000))
      let schemaText = ''
      let structuredCompletion: string | undefined
      for await (const event of readProcessLines({ child, stdout: child.stdout, progressIntervalMs })) {
        if (event.kind === 'progress') {
          yield { keepalive: { source: 'claude', elapsedMs: event.elapsedMs } }
          continue
        }
        if (event.kind !== 'line') continue
        const line = event.line
        if (!line.trim()) continue
        let msg: ClaudeStreamLine
        try {
          msg = JSON.parse(line) as ClaudeStreamLine
        } catch {
          continue
        }

        if (msg.type === 'system' && (msg as ClaudeStreamInit).subtype === 'init') {
          internalSessionId = (msg as ClaudeStreamInit).session_id
          watch.nativeSessionId = internalSessionId
          // Retain the provider identity even when the process fails before its result.
          yield { internal_session_id: internalSessionId, ...nativeStore }
          continue
        }

        if (msg.type === 'assistant') {
          const a = msg as ClaudeStreamAssistant
          const model = a.message?.model
          const observation = JSON.stringify([a.message?.id, model])
          if (!a.isApiErrorMessage && typeof model === 'string' && model.trim() && model !== '<synthetic>' && !observations.has(observation)) {
            observations.add(observation)
            yield { model, provider_models: [model] }
          }
          const content = a.message?.content ?? []
          for (const block of content) {
            if (block.type === 'text') {
              const text = a.isApiErrorMessage ? (apiError = sanitizeUpstreamErrorDetail(block.text)) : block.text
              if (a.isApiErrorMessage || findingsSchema === undefined) yield { content: text }
              else schemaText += text
            } else if (block.type === 'tool_use') {
              // claude-code-cli emits `tool_use` for its own built-in
              // tools (Read, Bash, Edit, ToolSearch, ...) and for any
              // MCP server tools loaded via --mcp-config. Surface them
              // to the caller as OpenAI tool_calls — that IS the
              // contract for callers that registered MCP servers and
              // want the model's tool surface visible.
              yield {
                tool_calls: [{
                  id: block.id,
                  name: block.name,
                  arguments: JSON.stringify(block.input ?? {}),
                }],
              }
              toolNames.set(block.id, block.name)
              watch.openTools.set(block.id, block.name)
              emittedAnyToolCall = true
            }
          }
          continue
        }

        if (msg.type === 'user') {
          // claude-code-cli answers its own tool_use with a tool_result block in a user message.
          const content = (msg as { message?: { content?: unknown } }).message?.content
          for (const block of Array.isArray(content) ? (content as Array<Record<string, unknown>>) : []) {
            const name = toolNames.get(String(block.tool_use_id))
            if (block.type === 'tool_result') watch.openTools.delete(String(block.tool_use_id))
            if (block.type === 'tool_result' && name) yield { tool_results: [toolResult(String(block.tool_use_id), name, block.is_error === true, block.content)] }
          }
          continue
        }
        if (msg.type === 'error') {
          const error = msg as { message?: string; error?: { message?: string } }
          sawError ??= sanitizeUpstreamErrorDetail(error.error?.message ?? error.message)
          continue
        }
        if (msg.type === 'result') {
          const result = msg as ClaudeStreamResult
          terminal = result
          usage = claudeResultUsage(result) ?? usage
          if (result.is_error || result.subtype !== 'success')
            sawError ??= sanitizeUpstreamErrorDetail(result.result || apiError)
          if (findingsSchema !== undefined && result.structured_output !== undefined && result.structured_output !== null)
            structuredCompletion = JSON.stringify(result.structured_output)
          // The native result is provisional. Continue parsing trailing usage and errors.
          continue
        }
      }

      const closed = await waitForHarnessExit(spawned)
      if (usage) yield { usage }

      if (signal.aborted) {
        yield { finish_reason: 'error', internal_session_id: internalSessionId, ...nativeStore }
        return
      }

      if (sawError || (apiError && (closed.code !== 0 || closed.signal !== null))) throw new BackendError(`claude upstream error: ${sawError || apiError}`, 'upstream')
      // A signal the bridge did not send, before the turn's result: the runner was killed.
      if (!terminal && closed.signal !== null) watch.exit = closed.signal
      await assertSuccessfulHarnessExit(spawned, 'claude', () => stderr.render())
      if (terminal) {
        const schemaCompletion = structuredCompletion ?? (findingsSchema !== undefined && schemaText ? schemaText : undefined)
        if (schemaCompletion) yield { content: schemaCompletion }
        yield {
          finish_reason: emittedAnyToolCall ? 'tool_calls' : 'stop',
          ...(schemaCompletion !== undefined || typeof terminal.result === 'string'
            ? { final_text: schemaCompletion ?? terminal.result }
            : {}),
          internal_session_id: terminal.session_id ?? internalSessionId,
          ...nativeStore,
        }
        return
      }

      // Claude Code ends every stream-json turn with a `result` event, success or
      // failure, so a stream without one is a truncated turn whatever the exit
      // status. Reporting it as `stop` let a client record a turn that ended on an
      // unanswered tool_use as complete.
      throw new BackendError(
        `claude exited 0 without its result event, so the turn is incomplete: ${stderr.render(300)}`,
        'upstream',
      )
    } finally {
      signal.removeEventListener('abort', onAbort)
      // Always tear down the whole subtree before releasing the slot.
      // Reaps MCP servers and tool sub-processes claude spawned. Pre-fix
      // this was `child.kill('SIGTERM')` which leaked grand-children.
      // A continuation needs proof the whole tree is gone: a scope that cgroup.kill emptied.
      watch.drained = (await terminateSpawned(spawned)) === 'stopped' && spawned.scope !== undefined
      releaseSpawner()
    }
    } finally {
      launch.cleanup()
    }
  }

  /**
   * Build the argv for `claude -p …`. Extracted so tests can verify
   * flag composition (json-mode, hosted-safe, resume, model) without
   * spawning a real subprocess.
   *
   * Non-native JSON mode is honored via `--append-system-prompt` — a
   * real Claude Code flag that cleanly layers the directive on top of
   * the user prompt without mutating it. Content may still arrive
   * fenced; callers should keep fence-stripping as a fallback.
   */
  buildArgs(
    req: ChatRequest,
    session: SessionRecord | null,
    mode: BridgeMode,
    mcp?: MaterializedMcpConfig | null,
    opts?: {
      userTextForArgv?: string
      /** Prompt intents the profile plan carries, each bound to its own flag below. */
      profilePrompt?: { systemPrompt?: string; appendSystemPrompt?: string }
      promptFile?: (kind: 'system' | 'append', text: string) => string
      /** One process for many stdin turns that asks the host before each tool. */
      retained?: true
    },
  ): string[] {
    // Two transport modes — see chat() for the rationale:
    //   - argv (`-p <text>`):       single-shot text mode. Used when user
    //                               text fits MAX_ARG_STRLEN.
    //   - stdin (--input-format=stream-json): interactive agent-loop mode.
    //                               Fallback for oversized user text.
    const argvMode = opts?.userTextForArgv !== undefined
    const args = argvMode
      ? ['-p', opts!.userTextForArgv!, '--output-format', 'stream-json', '--verbose']
      : ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    // Echoes each consumed stdin message with its uuid: the receipt a retained turn reads.
    if (opts?.retained) args.push('--replay-user-messages')
    const systemMessages = (req.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => contentToText(m.content))
      .filter((s) => s.length > 0)
    const systemBlocks = [
      opts?.profilePrompt?.appendSystemPrompt ?? null,
      ...systemMessages,
      renderLocalHarnessProfilePreamble(resolveAgentProfile(req, session)),
      wantsJsonObject(req) ? JSON_MODE_DIRECTIVE : null,
    ].filter((value): value is string => Boolean(value))

    // Model, effort, system prompt, unattended permission and output schema come from Claude's registry row,
    // the same resolver the Sandbox uses. The canonical wire id is `<harness>/<provider>/<model>`; anthropic is
    // claude-code's only provider, so its segment is stripped and any other passes through to fail in the CLI.
    // The output schema is the same profile field Codex passes to `exec --output-schema`.
    const modelArg = this.extractModel(req.model)?.replace(/^anthropic\//u, '') ?? null
    const effort = nativeReasoningControl('claude-code', resolveRequestedReasoningEffort(req, session))
    const findingsSchema = codexExecOutputSchema(req)
    const controls = resolveControls(CLAUDE_ROW, opts?.retained ? 'claude-stream' : 'exec', {
      ...(modelArg ? { model: modelArg } : {}),
      ...(effort ? { effort } : {}),
      systemPrompt: {
        ...(opts?.profilePrompt?.systemPrompt !== undefined ? { replace: opts.profilePrompt.systemPrompt } : {}),
        ...(systemBlocks.length > 0 ? { append: systemBlocks.join('\n\n') } : {}),
      },
      ...(mode === 'byob' && !opts?.retained ? { permissionMode: 'bypass' as const } : {}),
      ...(findingsSchema !== undefined ? { outputSchema: findingsSchema } : {}),
    })
    const refused = controls.refused[0]
    if (refused) throw new BackendError(`claude-code: ${refused.detail}`, 'capability_denied')
    args.push(...claudeArgvFit(controls.launch.args, opts?.promptFile))

    // MCP wiring — the canonical custom-tool surface. A profile-less request
    // may pass body/header MCP; an exact profile uses `agent_profile.mcp` and
    // rejects that second channel. Claude receives the selected set through
    // `--mcp-config <path>`, with its tools auto-allowed in byob mode.
    //
    // `--strict-mcp-config` goes on every launch, with or without a
    // request MCP set, so no other MCP source joins it: not the
    // operator's user-scope servers, not the local-scope servers the
    // host's `~/.claude.json` keeps for this directory (which
    // `--setting-sources` below does not drop), and not a workspace
    // `.mcp.json`. The caller's MCP set is the entire MCP surface.
    //
    // Custom tools come in via MCP — NOT via the OpenAI `tools[]`
    // emulation field. With MCP the caller's tools appear in
    // claude-code's native tool registry alongside Bash/Read/etc. and
    // get first-class calling semantics.
    //
    // A `hostConfiguration: 'user'` session is the stated exception: the user's own
    // MCP servers load beside the caller's set (CLAUDE_USER_SETTING_SOURCE_FLAGS).
    const userSetup = req.hostConfiguration === 'user'
    if (mcp) args.push('--mcp-config', mcp.configPath)
    if (!userSetup) args.push('--strict-mcp-config')
    if (mcp && mode !== 'hosted-safe') {
      args.push('--allowedTools', buildMcpAllowList(mcp.serverNames))
    }

    // The host user's `~/.claude` layer never reaches a bridged turn; the
    // caller provides every context source it wants (profile, system
    // prompt, MCP servers, prompt content). See CLAUDE_SETTING_SOURCE_FLAGS
    // for why this is not `--bare`; chat() also turns off auto-memory.
    args.push(...(userSetup ? CLAUDE_USER_SETTING_SOURCE_FLAGS : CLAUDE_SETTING_SOURCE_FLAGS))

    // Per-mode permission posture. Native tools (Bash/Read/Edit/etc.)
    // STAY ENABLED by design — the LLM should have full agentic
    // capability and pick the right tool (native or MCP-exposed) per
    // task. `--dangerously-skip-permissions` is the explicit ask:
    // full permissions, every tool, no interactive grant prompts.
    //
    // The "easily swappable with a real sandbox" property holds: when
    // the caller flips harness=sandbox, the same mcp config flows
    // through TCloudSandbox's AgentProfile.mcp slot and the
    // sandbox-host enforces isolation at the VM layer.
    if (mode === 'hosted-safe') {
      args.push(
        '--permission-mode', 'plan',
        '--disallowed-tools', 'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch',
      )
    } else if (opts?.retained) {
      args.push('--permission-prompt-tool', 'stdio')
    }

    if (session?.internalId) {
      args.push('--resume', session.internalId)
    }

    return args
  }

  /**
   * The user input of a turn, encoded for Claude's stream-json wire: inline images ride as base64 blocks.
   * System instructions are delivered exclusively by the native prompt flags.
   */
  composeStdinInput(req: ChatRequest, _session: SessionRecord | null): EncodedInput {
    return encodeMessages((req.messages ?? []).filter((message) => message.role !== 'system'), CLAUDE_CONTENT)
  }

  private extractModel(fullModel: string): string | null {
    if (fullModel.toLowerCase() === this.name) return null
    if (fullModel.startsWith(this.prefix)) {
      const rest = fullModel.slice(this.prefix.length)
      return rest.length > 0 ? rest : null
    }
    return null
  }
}

function claudeTransferChatRequest(request: ContextTransferRequest): ChatRequest {
  const cwd = request.workspace?.cwd
  if (!cwd) throw new BackendError('Claude Code native context import requires an explicit existing host workspace cwd', 'capability_denied')
  return {
    model: contextTransferRoute(request),
    messages: [], agent_profile: request.profile, session_id: request.plan.destination.sessionId,
    cwd: workspaceCwdPathForBase(cwd, 'host', 'Claude Code context transfer'), mode: 'byob',
  }
}
