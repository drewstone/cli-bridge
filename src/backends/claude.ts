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

import { dirname } from 'node:path'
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
import { contentToText, toolResult } from './content.js'
import { registerJailReadable } from '../jail/index.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertSuccessfulHarnessExit, readProcessLines, waitForHarnessExit } from './process-lines.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { writeStdinPayload } from './stdin-payload.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { chatContinuing, runnerDelta, type RunnerWatch } from './runner-continuation.js'
import { codexExecOutputSchema } from './codex.js'
import { nativeReasoningControl, workspaceCwdPathForBase, type ContextTransferRequest } from '@tangle-network/agent-interface'
import { assertWorkspacePlanSupported, materializeProfile } from '@tangle-network/agent-profile-materialize'
import { withResolvedResources } from '../profile-resources.js'
import {
  CLAUDE_NATIVE_IMPORT_VERSIONS,
  ClaudeContextTransfer,
  claudeConfigDir,
  qualifiedClaudeVersion,
  validateClaudeContextTransfer,
} from './claude-context-transfer.js'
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
  usage?: ClaudeNativeUsage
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

/** Claude Code computes this amount locally from token prices, not a billing receipt.
 * https://code.claude.com/docs/en/costs#using-the-usage-command */
function claudeResultUsage(result: ClaudeStreamResult): NonNullable<ChatDelta['usage']> | undefined {
  const usage = normalizeClaudeUsage(result.usage)
  const cost = result.total_cost_usd
  const estimate = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined
  if (!usage && estimate === undefined) return undefined
  return { ...usage, cost_known: false, ...(estimate === undefined ? {} : {
    estimated_cost: estimate, cost_provenance: 'catalog-estimate', cost_scope: 'total',
  }) }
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
 * the run workspace's CLAUDE.md and `.claude/` files, where the AgentProfile is
 * materialized, still load; `--settings` (the profile's generated settings)
 * applies whatever this list says.
 *
 * `--bare` also drops this layer, but it never reads OAuth credentials or the
 * keychain, which would sign every subscription seat out. This flag leaves auth
 * alone: the Linux credentials file, the macOS keychain and
 * `CLAUDE_CODE_OAUTH_TOKEN` keep working. Measured against Claude Code 2.1.299
 * by tests/claude-host-isolation.real.test.ts.
 */
export const CLAUDE_SETTING_SOURCE_FLAGS = ['--setting-sources', 'project,local'] as const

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
    // The installed resume protocol was qualified at these versions. A different
    // binary needs its own proof before advertisement.
    this.installedVersion = health.version
    this.nativeImportProtocolQualified = health.state === 'ready' && qualifiedClaudeVersion(health.version) !== undefined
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
    assertWorkspacePlanSupported(materializeProfile(withResolvedResources(profile), 'claude-code', { skip: ['mcp'], binds: [] }))
  }

  async prepareContextTransfer(
    request: ContextTransferRequest,
    _environmentId: string,
    signal: AbortSignal,
  ): Promise<PreparedContextTransfer> {
    this.validateContextTransfer(request)
    const installed = qualifiedClaudeVersion(this.installedVersion)
    const configDir = claudeConfigDir()
    if (!this.contextTransferAvailable() || !installed || !configDir) {
      throw new BackendError(
        `installed Claude Code native import protocol has not been qualified (installed: ${this.installedVersion ?? 'unknown'}; qualified: ${[...CLAUDE_NATIVE_IMPORT_VERSIONS].join(', ')})`,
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
    // Validate and apply the profile before allocating request-scoped MCP
    // files. A rejected plan must never strand a config containing secrets.
    //
    // Ordered before composeStdinInput because the profile's additive prompt is
    // part of the system content whose size decides argv-vs-stdin. Composing
    // stdin against a smaller block than buildArgs will emit lets the two
    // disagree at the cap, and the disagreement drops the system content from
    // BOTH transports rather than degrading it into the user message.
    const appliedReasoningEffort = nativeReasoningControl(
      'claude-code',
      resolveRequestedReasoningEffort(req, session),
    )
    const provisioned = provisionProfileWorkspace(
      req,
      session,
      'claude-code',
      cwd,
      profileExecutionIdentity(req, session, 'claude-code', appliedReasoningEffort),
    )
    const profilePrompt = {
      ...(provisioned.systemPrompt === undefined
        ? {}
        : { systemPrompt: provisioned.systemPrompt }),
      ...(provisioned.appendSystemPrompt === undefined
        ? {}
        : { appendSystemPrompt: provisioned.appendSystemPrompt }),
    }

    const stdinInput = this.composeStdinInput(req, session, profilePrompt)
    const userText = stdinInput.messages[0]?.content ?? ''
    const userFitsInArgv = Buffer.byteLength(userText, 'utf8') <= CLAUDE_ARGV_LIMIT_BYTES

    // Materialize MCP servers (if any) into a temp config file BEFORE
    // building args — buildArgs needs the path. Tracked so we can clean
    // up the temp dir after the subprocess exits.
    //
    // One MCP authority reaches this point: profile MCP for an exact profile,
    // otherwise body/header MCP. `resolveMcpServers` refuses mixed channels.
    const mcpMaterialized = writeMcpConfigFile(
      resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true }),
      req.session_id,
    )
    // The file holds the coordination bearer. Every exit, including a throw
    // while building argv and an abort before the process try, removes it.
    try {
    // Under an fs-jail the fresh tmpfs over /tmp hides this host-/tmp config;
    // expose its dir read-only so the confined claude can still read the
    // `--mcp-config` path. Same idiom as kimi/opencode. Measured without it:
    // `claude exited 1: Invalid MCP configuration: MCP config file not found`.
    if (mcpMaterialized) {
      registerJailReadable(req.jailSpec, dirname(mcpMaterialized.configPath))
    }
    const findingsSchema = codexExecOutputSchema(req)
    const args = this.buildArgs(req, session, mode, mcpMaterialized, {
      userTextForArgv: userFitsInArgv ? userText : undefined,
      profilePrompt,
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
    let spawned: Awaited<ReturnType<Spawner>>
    try {
      await admitNativeSubscription(req, { env: childEnv, args, flags: args,
        cwd: cwd ?? process.cwd(), model: req.model, executor: this.spawner.executionEnvironment })
      spawned = await this.spawner(this.bin, args, {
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
    } catch (error) {
      mcpMaterialized?.cleanup()
      throw error
    }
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
        const writeResult = await writeStdinPayload(child.stdin, stdinInput.messages)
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
      mcpMaterialized?.cleanup()
    }
    } finally {
      mcpMaterialized?.cleanup()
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
    const effort = nativeReasoningControl('claude-code', resolveRequestedReasoningEffort(req, session))
    if (effort) args.push('--effort', effort)

    // agent_profile.prompt.systemPrompt REPLACES claude-code's own system
    // prompt, so it goes to `--system-prompt` and nowhere else. Folding it in
    // with the additive block below (which this code used to do) left the
    // 27,673-byte built-in prompt on the wire while the caller believed it was
    // deleted — verified against claude-code 2.1.222: `--system-prompt` drops
    // the built-in prompt, `--append-system-prompt` keeps it.
    if (opts?.profilePrompt?.systemPrompt !== undefined) {
      args.push('--system-prompt', opts.profilePrompt.systemPrompt)
    }

    // Fold every ADDITIVE system source into ONE --append-system-prompt.
    // One, not several: claude-code-cli takes the LAST occurrence of the flag
    // and silently discards earlier ones (verified on the wire — two
    // --append-system-prompt values arrive as only the second), so a second
    // occurrence would drop whichever source lost the race. Sources, in the
    // order they compose:
    //   1. agent_profile.prompt.appendSystemPrompt — the profile's own
    //      addition, which is session-level configuration
    //   2. Caller's role:'system' messages (AI SDK sends them this way)
    //   3. Profile surface summary (skills/MCP/resources/permissions)
    //   4. JSON-mode directive (when responseFormat: json_object), last so
    //      nothing above can restate the output contract after it
    //
    // Why not stdin: an earlier version of this code flattened the
    // whole messages[] array (including role:'system') with `[role]`
    // tags and piped it through stdin. claude-code-cli reads
    // `[system] You are a security auditor...` as user-supplied
    // content that's trying to impersonate a system instruction —
    // its prompt-injection heuristic refuses to execute the request
    // and replies with a refusal explanation instead of invoking
    // any tools. Observed across multiple audit-bench coord runs:
    // 36-minute trials, zero tool calls, finish_reason=stop.
    //
    // The argv limit is MAX_ARG_STRLEN = 128 KiB per argument; we
    // cap at 120 KiB for headroom. When system content overflows
    // the cap, composeStdinInput's fallback wraps it into the user
    // message — degraded (may trip injection heuristics) but the
    // spawn still succeeds, which beats spawn E2BIG.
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
    if (systemBlocks.length > 0) {
      const merged = systemBlocks.join('\n\n')
      if (Buffer.byteLength(merged, 'utf8') <= CLAUDE_ARGV_LIMIT_BYTES) {
        args.push('--append-system-prompt', merged)
      }
    }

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
    if (mcp) args.push('--mcp-config', mcp.configPath)
    args.push('--strict-mcp-config')
    if (mcp && mode !== 'hosted-safe') {
      args.push('--allowedTools', buildMcpAllowList(mcp.serverNames))
    }

    // The host user's `~/.claude` layer never reaches a bridged turn; the
    // caller provides every context source it wants (profile, system
    // prompt, MCP servers, prompt content). See CLAUDE_SETTING_SOURCE_FLAGS
    // for why this is not `--bare`; chat() also turns off auto-memory.
    args.push(...CLAUDE_SETTING_SOURCE_FLAGS)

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
    } else if (mode === 'byob') {
      args.push('--dangerously-skip-permissions')
    }

    if (session?.internalId) {
      args.push('--resume', session.internalId)
    }

    // The canonical wire id is `<harness>/<provider>/<model>` (agent-runtime's
    // profileBridgeWireModel), and anthropic is claude-code's only provider —
    // the CLI's --model takes the bare model id, so the provider segment is
    // stripped here. Any OTHER provider segment passes through untouched and
    // fails loud in the CLI rather than being silently reinterpreted.
    const modelArg = this.extractModel(req.model)?.replace(/^anthropic\//u, '') ?? null
    if (modelArg) {
      args.push('--model', modelArg)
    }

    // The same profile field Codex passes to `exec --output-schema`. Claude
    // Code constrains the turn with `--json-schema`; the inner schema is the
    // argument, and a prose result stays prose for the analyst to reject.
    const findingsSchema = codexExecOutputSchema(req)
    if (findingsSchema !== undefined) {
      const schemaArg = JSON.stringify(findingsSchema)
      if (Buffer.byteLength(schemaArg, 'utf8') > CLAUDE_ARGV_LIMIT_BYTES)
        throw new BackendError('Claude findings schema exceeds the argument limit', 'not_configured')
      args.push('--json-schema', schemaArg)
    }

    return args
  }

  private flattenPrompt(messages: ChatRequest['messages']): string {
    if (messages.length === 1) return contentToText(messages[0]?.content ?? '')
    return messages.map((m) => `[${m.role}] ${contentToText(m.content)}`).join('\n\n')
  }

  /**
   * Compose the stdin payload for `--input-format stream-json`.
   *
   * Default path: stdin carries ONLY user-side content (current turn
   * + multi-turn history). All system content — agent profile
   * preamble, JSON-mode directive — goes through
   * `--append-system-prompt` in argv because claude-code-cli applies
   * it as a real system slot. Folding system content into a synthetic
   * `[SYSTEM INSTRUCTIONS]` user-side wrapper trips the model's
   * prompt-injection heuristic and it refuses to call tools.
   *
   * Fallback path (very rare): when system content exceeds the argv
   * `--append-system-prompt` size cap (~120 KiB), `buildArgs` skips
   * the flag and we wrap the system blocks into the user message
   * here. The model may treat it as injection (degraded behavior)
   * but the spawn still succeeds — better than `spawn E2BIG`.
   *
   * Multi-turn `messages[]` arrays serialize as one user message per
   * element with `[role]` tags so tool-result content (role: 'tool')
   * stays identifiable to the model.
   */
  composeStdinInput(
    req: ChatRequest,
    session: SessionRecord | null,
    profilePrompt?: { systemPrompt?: string; appendSystemPrompt?: string },
  ): { messages: Array<{ role: 'user'; content: string }> } {
    const systemMessages = (req.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => contentToText(m.content))
      .filter((s) => s.length > 0)
    // Mirrors buildArgs's additive block exactly, including the profile's
    // addition and its leading position — this function's only job is to
    // predict whether that block fits argv, and a different block predicts the
    // wrong answer. `profilePrompt.systemPrompt` is deliberately absent: it
    // rides `--system-prompt`, which has no interaction with this cap and must
    // never be wrapped into user content, where it would stop replacing
    // anything.
    const systemBlocks = [
      profilePrompt?.appendSystemPrompt ?? null,
      ...systemMessages,
      renderLocalHarnessProfilePreamble(resolveAgentProfile(req, session)),
      wantsJsonObject(req) ? JSON_MODE_DIRECTIVE : null,
    ].filter((value): value is string => Boolean(value))

    // Flatten only the non-system messages. `[role]` tags on user /
    // assistant / tool messages are fine (claude-code-cli expects
    // some conversation structure); only `[system]` tags trip the
    // injection heuristic, and we route those to argv above.
    const nonSystemMessages = (req.messages ?? []).filter((m) => m.role !== 'system')
    const userText = this.flattenPrompt(nonSystemMessages)

    // Mirror of `buildArgs`'s decision: if system content fits the
    // argv cap, it lives in --append-system-prompt and stdin gets
    // ONLY userText. Otherwise wrap (fallback).
    const systemMerged = systemBlocks.join('\n\n')
    const systemFitsInArgv = systemBlocks.length === 0
      || Buffer.byteLength(systemMerged, 'utf8') <= CLAUDE_ARGV_LIMIT_BYTES
    const content = systemFitsInArgv
      ? userText
      : `[SYSTEM INSTRUCTIONS]\n${systemMerged}\n\n[USER]\n${userText}`

    return { messages: [{ role: 'user', content }] }
  }

  /**
   * Parse `claude/sonnet` → `sonnet`, `claude` (bare) → null (default
   * model). Claude Code accepts short aliases and full version ids; we
   * pass whatever the caller wrote through unchanged.
   */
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
