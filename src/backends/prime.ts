/**
 * Prime Agent backend — drives prime-agent (the `@earendil-works` fork of the
 * Pi coding agent) on H-prime's harness row: `--mode acp`, through the shared
 * ACP client and the one live-session adapter (live-session-native.ts), for
 * one-shot turns and retained sessions alike.
 *
 * Model id scheme: `prime/<provider>/<model>` — provider and model are both
 * required so the run binds to an explicit entry in the materialized
 * `models.json` before the CLI starts. There is no ambient default model in an
 * isolated agent dir, so a bare `prime` id has nothing to run. The model is the
 * session's `model` config option, `[provider, model]` as JSON; reasoning
 * effort is the row's `--thinking` flag.
 *
 * `--daemon-socket <per-run path>` keeps any daemon prime-agent reaches private
 * to this run instead of the shared per-uid socket, so one session's HOME never
 * rides into another's. Usage: prime's ACP surface reports none (the row's
 * `usage` is `session-store`), so a turn's usage is read from the run's own
 * session files (`primeSessionUsage`).
 *
 * Isolation (fail-closed): prime-agent persists self-modification state
 * (`<agentDir>/harness/harness_state.json`) that rides every future system
 * prompt — persistent cross-session prompt injection if shared. Every run
 * therefore gets a bridge-owned HOME + agent dir (per bridge session when
 * `session_id` is set, ephemeral otherwise), with XDG_* pinned under that HOME.
 * Sharing state across runs requires the operator to name a persistent agent
 * dir explicitly (`PRIME_PERSISTENT_AGENT_DIR`); it is never a default.
 *
 * Credentials: an operator `models.json` (`PRIME_MODELS_JSON`) is materialized
 * verbatim into each isolated agent dir; with a persistent agent dir, that
 * dir's own `models.json` is read instead. Either way, provider `apiKey`
 * entries that name environment variables are forwarded into the child env by
 * exact name; the rest of the environment is a neutral allowlist, so ambient
 * provider keys never reach the CLI or its tools. The host executors apply
 * their own allowlist on top (executors/host.ts `sanitizeHostEnv`): the
 * fork's `PRIME_*` knobs pass by prefix there, and the apiKey names are
 * declared per spawn as `envPassthroughKeys`.
 *
 * Vision: images in the request ride the prompt as ACP image blocks.
 *
 * AgentProfile coverage is the SHARED prime agent-dir lowering in
 * `@tangle-network/agent-profile-materialize` — the same implementation
 * sdk-provider-prime runs in-sandbox, so the two executors driving this fork
 * cannot disagree about what it can honor. It accepts prompt replace/append,
 * instructions, inline skills and subagents, and refuses every other dimension
 * loudly with the fork evidence. MCP is the one exception lowered here: the
 * shared reader still refuses it with the TypeScript fork's (0.7) evidence,
 * while prime-agent 0.10 (the Rust build) mounts a settings.json `mcpServers`
 * entry in its REPL as `mcp.call_tool(server, tool, args)` (measured on
 * 0.10.3), so this backend writes the request's servers there. This file keeps
 * only what is genuinely transport-specific: the argv,
 * host-process isolation (HOME + XDG + per-run daemon socket), MCP settings,
 * and operator credential handling.
 *
 * Known fork defect this backend defends against: a spontaneously crashed
 * IPython kernel is never re-provisioned headlessly. Every later `ipython`
 * call fails with a known marker (PRIME_KERNEL_DEAD_MARKERS), which is treated
 * as session-fatal rather than retryable, so a dead kernel cannot burn the
 * caller's whole `execution.timeoutMs` against a permanently broken tool.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import {
  assertPrimeModelAgreement,
  matchPrimeKernelDeadMarker,
  materializePrimeProfileControls,
  parsePrimeModelsJson,
  PRIME_HARNESS_STATE_ENV_DENYLIST,
  PRIME_KERNEL_ENV_PASSTHROUGH,
  primeAgentDirEnv,
  primeProfileNeedsAgentDir,
  primeApiKeyEnvNames,
  PrimeHarnessStateError,
  PrimeProfileError,
  type PrimeProfileControls,
  primeThinkingLevel,
  prunePrimeProfileMaterial,
  readPrimeProfileControls,
  writePrimeAgentFile,
} from '@tangle-network/agent-profile-materialize'
import type { AgentEnvironmentCapabilities, AgentProfile } from '@tangle-network/agent-interface'
import type {
  BackendHealth, ChatDelta, ChatMessage, ChatRequest, McpServerSpec, NativeSession, NativeSessionBackend,
} from './types.js'
import { BackendError, JSON_MODE_DIRECTIVE, wantsJsonObject } from './types.js'
import { versionHealth } from './health.js'
import { assertModeSupported } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import {
  assertProfileRequestAuthority,
  resolveAgentProfile,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import {
  resolveMcpServers,
} from './profile-mcp.js'
import {
  resolvePromptMessages,
} from './profile-prompt.js'
import { contentToText, extractImageAttachments } from './content.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { OPERATOR_TRANSPORT_ENV_KEYS } from '../executors/host.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { openNativeSession, type AcpUsage, type LiveNativeSession } from './live-session-native.js'
import { liveChat, rowLaunch } from './wire-backend.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { registerJailReadable, registerJailWritable } from '../jail/index.js'
import { hostRequestJail } from '../jail/host-request.js'
import { piUsageReceiptsFromEvent } from './pi.js'

export interface PrimeBackendOptions {
  bin: string
  timeoutMs: number
  /** Root for bridge-owned per-session prime state (isolated HOMEs + agent dirs). */
  stateDir: string
  /** Operator models.json materialized verbatim into every isolated agent dir. */
  modelsJsonPath?: string
  /**
   * Operator-owned agent dir shared across runs — the explicit opt-in to
   * prime-agent's persistent self-modification state. Mutually exclusive with
   * modelsJsonPath: a shared dir's models.json belongs to the operator, and
   * overwriting it per request would be a silent config clobber.
   */
  persistentAgentDir?: string
  /** Subprocess spawner. Defaults to the scoped host spawner. */
  spawner?: Spawner
  /** The operator's jail settings; a retained session resolves its own jail from them, as the chat route does. */
  jailEnv?: NodeJS.ProcessEnv
}

/** Parsed `prime/<provider>/<model>` selection. Incomplete ids are rejected before spawn. */
interface PrimeModelSpec {
  provider?: string
  model?: string
}

function parsePrimeModelId(model: string): PrimeModelSpec {
  const m = model.toLowerCase()
  if (m === 'prime') return {}
  if (!m.startsWith('prime/')) return {}
  const rest = model.slice('prime/'.length) // preserve original case for the model id
  const slash = rest.indexOf('/')
  if (slash === -1) return { model: rest }
  return { provider: rest.slice(0, slash), model: rest.slice(slash + 1) }
}

/**
 * Neutral env allowlist for the prime-agent process tree. Deliberately absent:
 * HOME and XDG_* (pinned per run below) and every ambient provider key —
 * credentials reach the child only when the materialized models.json names
 * them. The prime-specific kernel knobs come from the shared fork contract, so
 * an operator-prepared Python kernel survives the HOME isolation (the kernel
 * venv defaults to `$HOME/.prime/agent/kernel-venv`, which a fresh HOME would
 * otherwise re-bootstrap on every run).
 */
const PRIME_INHERITED_ENV_KEYS: readonly string[] = [
  'PATH',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'NVM_DIR',
  'PNPM_HOME',
  ...PRIME_KERNEL_ENV_PASSTHROUGH,
  // The host's route to the network: kept for an unconfined child, dropped by the host spawner for a jailed one.
  ...OPERATOR_TRANSPORT_ENV_KEYS,
]

export function primeProcessEnvironment(
  inherited: NodeJS.ProcessEnv,
  requestValues: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {}
  for (const key of PRIME_INHERITED_ENV_KEYS) {
    const value = inherited[key]
    if (typeof value === 'string' && value.length > 0) child[key] = value
  }
  for (const [key, value] of Object.entries(requestValues)) {
    if (typeof value === 'string' && value.length > 0) child[key] = value
  }
  // The harness-store redirects are excluded from the allowlist above; deleting
  // them again is the guard that survives a future well-meaning addition, since
  // either one silently re-points the self-modifying store outside the isolated
  // agent dir.
  for (const key of PRIME_HARNESS_STATE_ENV_DENYLIST) delete child[key]
  return child
}

/**
 * Environment variables the materialized models.json names as `apiKey`
 * sources. prime resolves an apiKey value as env-var first, literal second
 * (core/resolve-config-value.ts), so forwarding exactly the named variables
 * lets operators keep secrets out of the file without opening the whole
 * ambient environment to the CLI's tools.
 */
export function primeApiKeyEnv(
  modelsConfig: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of primeApiKeyEnvNames(modelsConfig)) {
    const value = env[name]
    if (typeof value === 'string' && value.length > 0) out[name] = value
  }
  return out
}

/** The env-shaped `apiKey` name a models.json provider declares as its
 *  credential source, undefined when the provider is absent or uses a literal
 *  or command form. Same env-shape predicate as the materialize package's
 *  `primeApiKeyEnvNames`, scoped to one provider so an unrelated provider's
 *  missing key never blocks a run. */
export function primeProviderApiKeyEnvName(
  modelsConfig: Record<string, unknown>,
  provider: string,
): string | undefined {
  const providers = (modelsConfig as { providers?: Record<string, unknown> }).providers
  const block = providers?.[provider]
  if (!block || typeof block !== 'object') return undefined
  const apiKey = (block as { apiKey?: unknown }).apiKey
  return typeof apiKey === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(apiKey) ? apiKey : undefined
}

/** Fail closed on a run whose provider names an apiKey env var the bridge
 *  environment does not set. Prime resolves apiKey env-var first and LITERAL
 *  second, so the unset name would silently fly as the credential string —
 *  the provider answers `401 … Your api key: ****_KEY is invalid` and the
 *  operator learns about a bridge-env gap from a confused upstream error
 *  instead of a config error that names it. */
export function assertPrimeProviderApiKeyForwarded(
  modelsConfig: Record<string, unknown>,
  provider: string,
  env: NodeJS.ProcessEnv,
  source: string,
): void {
  const name = primeProviderApiKeyEnvName(modelsConfig, provider)
  if (name === undefined) return
  const value = env[name]
  if (typeof value === 'string' && value.length > 0) return
  throw new BackendError(
    `models.json (${source}) provider '${provider}' names apiKey env var ${name}, but it is not set in the `
      + 'bridge environment; prime would send the variable NAME as the literal credential. '
      + `Set ${name} for the bridge process or rotate the models.json entry.`,
    'not_configured',
  )
}

/**
 * The request's MCP servers in the `mcpServers` schema of prime-agent 0.10's
 * `<agentDir>/settings.json`, the file `prime-agent mcp add` writes and its
 * Python runtime mounts as `mcp.call_tool(server, tool, args)` in the REPL
 * (prime-agent-runtime rlm/mcp.py): stdio `{type, command, args, env}`, whose
 * env values must be `{env: NAME}` references into the agent's own
 * environment, and streamable HTTP `{type: 'http', url, headers}`. A stdio env
 * value therefore rides the prime process env under the generated name its
 * reference points at. Null when nothing is requested.
 */
export function primeMcpSettings(
  specs: Record<string, McpServerSpec> | null,
): { servers: Record<string, Record<string, unknown>>; env: Record<string, string> } | null {
  if (!specs) return null
  const servers: Record<string, Record<string, unknown>> = {}
  const env: Record<string, string> = {}
  const refuse = (name: string, reason: string): never => {
    throw new BackendError(`backend prime cannot mount MCP server ${JSON.stringify(name)}: ${reason}`, 'not_configured')
  }
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.enabled === false) continue
    if (spec.timeout !== undefined) refuse(name, 'prime-agent 0.10 reads no per-server tool-call timeout')
    if (spec.type === 'sse') refuse(name, 'prime-agent 0.10 mounts stdio and streamable-HTTP MCP servers only')
    if (spec.type === 'http' || (spec.type === undefined && !spec.command && spec.url)) {
      if (!spec.url) refuse(name, 'an HTTP server needs a url')
      servers[name] = {
        type: 'http',
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
      }
      continue
    }
    if (!spec.command) refuse(name, 'a stdio server needs a command')
    const references: Record<string, { env: string }> = {}
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      // prime resolves each reference from its own environment, which carries no empty value.
      if (value === '') refuse(name, `env ${JSON.stringify(key)} is empty, and prime-agent 0.10 reads MCP env only by reference`)
      const source = `CLI_BRIDGE_PRIME_MCP_ENV_${Object.keys(env).length}`
      env[source] = value
      references[key] = { env: source }
    }
    servers[name] = {
      type: 'stdio',
      command: spec.command,
      ...(spec.args && spec.args.length > 0 ? { args: spec.args } : {}),
      ...(Object.keys(references).length > 0 ? { env: references } : {}),
    }
  }
  return Object.keys(servers).length > 0 ? { servers, env } : null
}

/**
 * Put exactly `servers` (none when null) in the agent dir's settings.json,
 * keeping every other setting prime itself wrote there. Atomic and owner-only,
 * like models.json: prime reads the file at startup, and a header may carry a
 * credential.
 */
export function writePrimeMcpSettings(agentDir: string, servers: Record<string, unknown> | null): void {
  const path = join(agentDir, 'settings.json')
  if (!existsSync(path) && !servers) return
  const settings: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${path} is not a JSON object`)
  const { mcpServers: previous, ...rest } = settings as Record<string, unknown>
  if (!servers && previous === undefined) return
  writePrimeAgentFile(path, `${JSON.stringify(servers ? { ...rest, mcpServers: servers } : rest, null, 2)}\n`)
}

/**
 * What a retained prime session proves. prime asks no permission and offers no
 * other interaction (its tools run unconditionally), so it declares none, and
 * a turn that requests one is refused at admission.
 */
export function primeNativeCapabilities(): AgentEnvironmentCapabilities {
  return {
    profile: {
      namedProfiles: false,
      systemPrompt: { replace: true, append: true },
      instructions: true,
      tools: false,
      permissions: false,
      mcp: true,
      subagents: true,
      resources: { files: false, instructions: true, tools: false, skills: true, agents: false, commands: false },
      hooks: false,
      modes: false,
      runtimeUpdate: false,
      validation: true,
    },
    streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
    retainedControl: { exactRunIdentity: true, resultIdentity: true, eventIdentity: true, cancellationIdempotency: true },
    nativeContinuation: { atomicBoundary: true, requestIdempotency: true, admissionControl: true },
    sessions: { continue: true, list: true, messages: true },
    workspace: { read: true, write: true, exec: true, git: true, upload: false, download: false },
    branching: { checkpoint: false, fork: false },
    placement: true,
    usage: true,
    confidential: false,
  }
}

/**
 * One authority per run. The harness pin and the model agreement are both
 * enforced by the shared lowering, so this backend only renders the refusal in
 * its own typed error contract — a profile can never be scored against a model
 * it does not name, and a profile pinned to another harness never runs here.
 */
function assertPrimeProfileBinding(
  profile: AgentProfile,
  spec: { provider: string; model: string },
): void {
  translatePrimeProfileError(() =>
    assertPrimeModelAgreement(profile, { provider: spec.provider, model: spec.model }),
  )
  // `extensions.prime` is the one profile namespace that is NOT a fork fact:
  // it names controls a specific executor implements, and this backend
  // implements none. Other backends' namespaces are ignored per the extensions
  // contract; this one must not be, or a caller would believe a prime-specific
  // knob is in force.
  const primeExtensions = Object.keys(profile.extensions?.prime ?? {})
  if (primeExtensions.length > 0) {
    throw new BackendError(
      `agent_profile.extensions.prime is not supported by backend prime: unsupported controls `
      + `(${primeExtensions.sort().join(', ')}); this backend defines no prime extension knobs`,
      'not_configured',
    )
  }
}

/**
 * Render a shared-lowering refusal as this backend's typed error.
 *
 * `unsupported` is a capability the fork verifiably lacks (`not_configured`);
 * `invalid` is a caller declaration this backend cannot accept
 * (`parse_error`). The reason text — where the fork evidence lives — is never
 * rewritten here, so it cannot drift from the other executor's copy.
 */
function translatePrimeProfileError<T>(run: () => T): T {
  try {
    return run()
  } catch (err) {
    if (err instanceof PrimeProfileError) {
      throw new BackendError(
        `agent_profile.${err.control} ${
          err.kind === 'unsupported' ? 'is not supported by backend prime' : 'is invalid'
        }: ${err.reason}`,
        err.kind === 'unsupported' ? 'not_configured' : 'parse_error',
        err,
      )
    }
    throw err
  }
}

/** One prime run, prepared and not yet started (see `PrimeBackend.prepareRun`). */
interface PreparedPrimeRun {
  provider: string
  model: string
  args: string[]
  env: NodeJS.ProcessEnv
  envPassthroughKeys: string[]
  runCwd: string | undefined
  home: ProvisionedPrimeHome
}

/** Bound on every ACP request except a prompt (initialize, session/new, session/load, cancel). */
const PRIME_REQUEST_TIMEOUT_CAP_MS = 30_000

const PRIME_ROW = HARNESS_ROWS.prime
const PRIME_LAUNCH = rowLaunch(PRIME_ROW, 'acp')

interface ProvisionedPrimeHome {
  home: string
  agentDir: string
  sessionArtifactDir: string
  /** Per-run dir for request-scoped prompt files, outside the agent dir. */
  promptDir: string
  /** Short tmpdir-based socket path — AF_UNIX paths cap at ~104 bytes. */
  daemonSocketPath: string
  /** The socket's own dir; a jail must expose it writable or the daemon cannot lock/bind. */
  socketDir: string
  apiKeyEnv: Record<string, string>
  cleanup: () => void
}

export class PrimeBackend implements NativeSessionBackend {
  readonly name = 'prime'
  readonly defaultExecutionTimeoutMs: number
  readonly nativeModes = ['byob'] as const
  private readonly spawner: Spawner

  constructor(private readonly opts: PrimeBackendOptions) {
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.spawner = opts.spawner ?? scopedHostSpawner
    if (opts.modelsJsonPath && opts.persistentAgentDir) {
      throw new Error(
        'prime backend cannot take both modelsJsonPath and persistentAgentDir: a persistent agent dir '
        + 'owns its models.json, and materializing over it would silently clobber operator config',
      )
    }
    if (opts.modelsJsonPath) {
      // Validate at construction so a broken operator file fails the server
      // start, not the first request.
      parsePrimeModelsJson(readFileSync(opts.modelsJsonPath, 'utf8'), opts.modelsJsonPath)
    }
    if (opts.persistentAgentDir && !statSync(opts.persistentAgentDir).isDirectory()) {
      throw new Error(`prime persistentAgentDir is not a directory: ${opts.persistentAgentDir}`)
    }
  }

  matches(model: string): boolean {
    const m = model.toLowerCase()
    return m === 'prime' || m.startsWith('prime/')
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    return versionHealth(this.name, this.opts.bin, this.spawner, undefined, signal)
  }

  nativeCapabilities(): AgentEnvironmentCapabilities {
    return primeNativeCapabilities()
  }

  /**
   * One retained `prime-agent --mode acp` per session (H-prime's row), launched exactly like a one-shot turn:
   * the same isolated HOME and agent dir, models.json, MCP settings, profile flags and env allowlist.
   */
  async startNativeSession(
    req: ChatRequest,
    session: SessionRecord | null,
    signal?: AbortSignal,
  ): Promise<NativeSession> {
    // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
    req.jailSpec ??= hostRequestJail(req, this.name, this.opts.jailEnv ?? process.env)
    return (await this.open(req, session, resolvePromptMessages(req, session, this.name), signal)).session
  }

  async *chat(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
  ): AsyncIterable<ChatDelta> {
    const promptMessages = resolvePromptMessages(req, session, this.name)
    const promptText = buildPromptText(promptMessages)
    if (!promptText) {
      throw new BackendError('backend prime received no prompt text', 'parse_error')
    }
    const native = await this.open(req, session, promptMessages, signal)
    const images = this.imageFiles(req, native.promptDir)
    yield* liveChat(native.session, promptText, signal, this.name, PRIME_LAUNCH.kind, {
      options: { images },
      // A crashed IPython kernel is never re-provisioned headlessly, so every later `ipython` call fails with a
      // known marker: the session is unrecoverable rather than retryable. The model's own text is not scanned,
      // so an answer that quotes a marker cannot fail the run.
      inspect: (event) => {
        if (event.kind === 'text' || event.kind === 'reasoning') return
        const marker = matchPrimeKernelDeadMarker(JSON.stringify(event))
        if (marker !== undefined) {
          throw new BackendError(
            `prime IPython kernel died (${JSON.stringify(marker)}) and prime-agent never `
            + 're-provisions it headlessly; this session is unrecoverable — start a new one',
            'upstream',
          )
        }
      },
    })
  }

  /** The request's images as files in the run's prompt dir, which the jail exposes readable. */
  private imageFiles(req: ChatRequest, promptDir: string): Array<{ path: string; mediaType: string }> {
    return extractImageAttachments(req.messages).map((image, index) => {
      const path = join(promptDir, `image-${index}`)
      writeFileSync(path, image.data, { mode: 0o600 })
      return { path, mediaType: image.mediaType }
    })
  }

  /** Start prime on its ACP wire and open (or load) the session; the run's HOME is released when it closes. */
  private async open(
    req: ChatRequest,
    session: SessionRecord | null,
    promptMessages: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<{ session: LiveNativeSession; promptDir: string }> {
    this.assertRunnable(req)
    const prepared = this.prepareRun(req, session, promptMessages)
    const spawned = await this.spawnRun(req, prepared, signal)
    const spawnError = spawned.spawnError?.()
    if (spawnError) {
      await terminateSpawned(spawned)
      spawned.release()
      prepared.home.cleanup()
      throw new BackendError(`prime spawn failed: ${spawnError.message}`, 'upstream', spawnError)
    }
    const home = prepared.home
    const live = await openNativeSession(PRIME_LAUNCH, spawned, {
      name: this.name,
      capabilities: primeNativeCapabilities(),
      cwd: prepared.runCwd ?? process.cwd(),
      // MCP servers ride the agent dir's settings.json (prepareRun), where prime-agent mounts them in its REPL.
      mcpServers: [],
      resumeSessionId: session?.internalId || null,
      setup: { config: [{ id: 'model', value: JSON.stringify([prepared.provider, prepared.model]) }] },
      usageSource: () => primeSessionUsage(home),
      requestTimeoutMs: this.defaultExecutionTimeoutMs > 0
        ? Math.min(this.defaultExecutionTimeoutMs, PRIME_REQUEST_TIMEOUT_CAP_MS)
        : PRIME_REQUEST_TIMEOUT_CAP_MS,
      cleanup: async () => {
        await shutdownPrimeDaemon(this.opts.bin, home.daemonSocketPath, prepared.env)
        home.cleanup()
      },
    }, signal)
    return { session: live, promptDir: home.promptDir }
  }

  private assertRunnable(req: ChatRequest): void {
    assertModeSupported(this.name, req.mode ?? 'byob', ['byob'],
      'prime-agent has native tools (ipython/bash/files); hosted-safe requires a verified tool-disable path')

    if (this.spawner.executionEnvironment === 'test-double' && process.env.VITEST !== 'true') {
      throw new BackendError(
        'backend prime test-double executors are only accepted by the test runner',
        'not_configured',
      )
    }
  }

  /**
   * Everything a prime run needs before its process starts: the model binding,
   * the profile and MCP lowering into the run's own agent dir, the argv and the
   * child env. Shared by one-shot turns and retained sessions so the two cannot
   * launch prime differently. The returned HOME is the caller's to clean up.
   */
  private prepareRun(req: ChatRequest, session: SessionRecord | null, promptMessages: ChatMessage[]): PreparedPrimeRun {
    const spec = parsePrimeModelId(req.model)
    if (!spec.provider || !spec.model) {
      throw new BackendError(
        'backend prime requires an explicit prime/<provider>/<model> so the run binds to a provider entry '
        + 'in the materialized models.json',
        'not_configured',
      )
    }

    // MCP servers, request-scoped or agent_profile.mcp (resolveMcpServers
    // merges both; entries with enabled:false are OFF), become the run's own
    // `<agentDir>/settings.json` mcpServers: prime-agent 0.10 mounts them in
    // its Python REPL as `mcp.call_tool(server, tool, args)`.
    const mcpSpecs = resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: false })
    const mcp = primeMcpSettings(mcpSpecs)
    if (mcp && this.opts.persistentAgentDir) {
      throw new BackendError(
        `backend prime cannot mount MCP servers (requested: ${Object.keys(mcp.servers).join(', ')}) into `
        + 'PRIME_PERSISTENT_AGENT_DIR: they live in the agent dir\'s settings.json, which is operator-owned; '
        + 'drop the persistent dir or the MCP servers',
        'not_configured',
      )
    }

    const profile = resolveAgentProfile(req, session)
    let profileControls: PrimeProfileControls | null = null
    if (profile) {
      assertProfileRequestAuthority(req, session)
      assertPrimeProfileBinding(profile, { provider: spec.provider, model: spec.model })
      // The Bridge lowers agent_profile.mcp itself (above); the shared reader
      // still refuses it with the 0.7 fork's evidence, so it reads the rest.
      const { mcp: _loweredByBridge, ...forkProfile } = profile
      profileControls = translatePrimeProfileError(() => readPrimeProfileControls(forkProfile as AgentProfile))
      // Prompts and skills are bound by flag, so they land in this run's own
      // prompt dir and are safe against any agent dir. Instructions and the
      // subagent roster are located BY the agent dir and have no flag, so they
      // are refused when that dir is operator-owned.
      if (primeProfileNeedsAgentDir(profileControls) && this.opts.persistentAgentDir) {
        throw new BackendError(
          'agent_profile instructions/subagents can only be written into the agent dir itself, and '
          + 'PRIME_PERSISTENT_AGENT_DIR names an operator-owned dir this backend must not rewrite; '
          + 'drop the persistent dir or strip those profile dimensions',
          'not_configured',
        )
      }
    }
    // The model is the session's `model` config option (`open`); the row's launch carries no model flag.
    const args: string[] = [...PRIME_LAUNCH.args]
    const requestedReasoningEffort = resolveRequestedReasoningEffort(req, session)
    const thinking = translatePrimeProfileError(() =>
      primeThinkingLevel(requestedReasoningEffort),
    )
    if (thinking) args.push('--thinking', thinking)

    const home = this.provisionHome(req.session_id, spec.provider)
    try {
      // A session's agent dir outlives its turns, so every run rewrites the
      // MCP set, an empty one included: a server an earlier turn mounted must
      // not stay mounted for a turn that no longer asks for it.
      if (!this.opts.persistentAgentDir) writePrimeMcpSettings(home.agentDir, mcp?.servers ?? null)
    } catch (err) {
      home.cleanup()
      throw new BackendError(
        `prime could not write its MCP settings: ${err instanceof Error ? err.message : String(err)}`,
        'upstream',
        err,
      )
    }
    // The shared lowering writes the profile's prompt files and skills into
    // this run's prompt dir, its instructions and subagent roster into the
    // agent dir, and returns the flags that bind them. The prune runs even when
    // the current profile carries nothing, so a session dir whose in-band
    // profile shrank does not keep serving the previous turn's material.
    if (profileControls) {
      const materializeOptions = { flagFileRoot: home.promptDir }
      try {
        prunePrimeProfileMaterial(
          this.opts.persistentAgentDir ? home.promptDir : home.agentDir,
          materializeOptions,
        )
        args.push(
          ...materializePrimeProfileControls(home.agentDir, profileControls, materializeOptions),
        )
      } catch (err) {
        home.cleanup()
        if (err instanceof PrimeHarnessStateError) {
          throw new BackendError(err.message, 'upstream', err)
        }
        throw translatePrimeProfileError(() => {
          throw err
        })
      }
    }

    // Every ADDITIVE system source the REQUEST carries folds into one more
    // --append-system-prompt (the flag accumulates in order, fork
    // cli/args.ts:141-143), after the profile's own addition and with the
    // JSON-mode directive last so nothing restates the output contract after
    // it. It is written as a FILE (resolved by the fork when the path exists,
    // resource-loader.ts:41-56) outside the agent dir, so it carries no argv
    // size ceiling and works unchanged against an operator-owned agent dir.
    const requestAppendBlocks = [
      ...promptMessages
        .filter((message) => message.role === 'system')
        .map((message) => contentToText(message.content))
        .filter(Boolean),
      wantsJsonObject(req) ? JSON_MODE_DIRECTIVE : null,
    ].filter((value): value is string => Boolean(value))
    if (requestAppendBlocks.length > 0) {
      const appendPath = join(home.promptDir, 'request-append-system-prompt.md')
      try {
        writePrimeAgentFile(appendPath, requestAppendBlocks.join('\n\n'))
      } catch (err) {
        home.cleanup()
        throw new BackendError(
          `prime could not materialize the request system prompt: ${err instanceof Error ? err.message : String(err)}`,
          'upstream',
          err,
        )
      }
      args.push('--append-system-prompt', appendPath)
    }
    // The session dir is the run's own (per bridge session, or ephemeral), so the session files the usage
    // reader sums are this session's alone; a continued session is loaded by its id over ACP.
    args.push('--session-dir', home.sessionArtifactDir)
    args.push('--daemon-socket', home.daemonSocketPath)

    const runCwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)
    // The socket dir lives under the HOST tmpdir, which every jail mode
    // hides: write-jail binds the host root read-only and fs-jail replaces
    // /tmp with an empty tmpfs. The fork's daemon supervisor takes a lockfile
    // beside the socket before it listens, so an unexposed dir dies as
    // "Prime Agent daemon exited during startup" with EACCES/ENOENT on
    // `<socket>.lock` in the daemon log (reproduced against fork be9e2fa0).
    // The prompt dir carries --append-system-prompt and profile files; an
    // fs-jail that cannot see the path makes the fork take it as literal
    // prompt text (resource-loader.ts resolves a path only when it exists).
    //
    // The request cwd is where the caller asked the agent to RUN; a jail
    // confines it, it must not silently revoke it. An fs-jail without the
    // cwd registered cannot even read the working directory — a
    // file-delivered trajectory (traces' prime engine passes cwd with
    // trajectory.otlp.jsonl inside) would vanish for the agent.
    registerJailWritable(req.jailSpec, home.home, home.sessionArtifactDir, home.socketDir, runCwd ?? '')
    registerJailReadable(req.jailSpec, home.promptDir)

    const requestEnv = {
      HOME: home.home,
      XDG_DATA_HOME: join(home.home, '.local', 'share'),
      XDG_CONFIG_HOME: join(home.home, '.config'),
      XDG_CACHE_HOME: join(home.home, '.cache'),
      ...primeAgentDirEnv(home.agentDir),
      ...home.apiKeyEnv,
      ...(mcp?.env ?? {}),
    }
    return {
      provider: spec.provider,
      model: spec.model,
      args,
      env: primeProcessEnvironment(process.env, requestEnv),
      // The host executors re-filter the child env through their own
      // allowlist; the apiKey names a models.json picks are arbitrary
      // (DEEPSEEK_API_KEY, TANGLE_ROUTER_KEY, ...), so they are declared
      // by exact name or the fork resolves the bare name as the literal key.
      // The MCP env references are declared the same way.
      envPassthroughKeys: [...Object.keys(home.apiKeyEnv), ...Object.keys(mcp?.env ?? {})],
      runCwd,
      home,
    }
  }

  /** Start the run's prime process; a spawn that throws releases the run's HOME. */
  private async spawnRun(
    req: ChatRequest,
    prepared: PreparedPrimeRun,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<Spawner>>> {
    try {
      return await this.spawner(this.opts.bin, prepared.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: prepared.runCwd,
        env: prepared.env,
        envPassthroughKeys: prepared.envPassthroughKeys,
        ...(signal ? { signal } : {}),
        ...(req.session_id ? { sessionId: req.session_id } : {}),
        ...(req.jailSpec ? { jail: req.jailSpec } : {}),
        ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
        ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      })
    } catch (err) {
      prepared.home.cleanup()
      throw err
    }
  }

  /**
   * A bridge-owned HOME per run: stable under stateDir for a named bridge
   * session (so `--continue` finds its artifacts next turn), ephemeral
   * otherwise. The daemon socket lives in its own short tmp dir in both cases
   * because AF_UNIX socket paths cap near 104 bytes and stateDir may be deep.
   */
  private provisionHome(sessionId: string | undefined, provider: string | undefined): ProvisionedPrimeHome {
    mkdirSync(this.opts.stateDir, { recursive: true })
    const ephemeral = sessionId === undefined
    const base = ephemeral
      ? mkdtempSync(join(this.opts.stateDir, 'ephemeral-'))
      : join(this.opts.stateDir, 'sessions', createHash('sha256').update(sessionId).digest('hex').slice(0, 32))
    const home = join(base, 'home')
    const agentDir = this.opts.persistentAgentDir ?? join(home, '.prime', 'agent')
    const sessionArtifactDir = join(base, 'session-artifacts')
    // Request-scoped prompt files live beside the HOME, never inside the agent
    // dir, so they work unchanged against an operator-owned persistent dir.
    const promptDir = join(base, 'prompt')
    mkdirSync(home, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(sessionArtifactDir, { recursive: true })
    mkdirSync(promptDir, { recursive: true })

    let apiKeyEnv: Record<string, string> = {}
    if (this.opts.modelsJsonPath) {
      // Re-read per run so operator rotation lands without a bridge restart.
      const text = readFileSync(this.opts.modelsJsonPath, 'utf8')
      const parsed = parsePrimeModelsJson(text, this.opts.modelsJsonPath)
      // Atomic + owner-only: the fork re-reads models.json at model-resolution
      // time, so a live process must never observe a partial write, and this
      // file carries the operator's real credentials.
      writePrimeAgentFile(join(agentDir, 'models.json'), text)
      apiKeyEnv = primeApiKeyEnv(parsed, process.env)
      if (provider !== undefined) {
        assertPrimeProviderApiKeyForwarded(parsed, provider, process.env, this.opts.modelsJsonPath)
      }
    } else if (this.opts.persistentAgentDir) {
      // The operator dir's own models.json names the env vars its apiKeys
      // resolve from; forward exactly those, because prime resolves an apiKey
      // env-var first and LITERAL second — an unforwarded name would silently
      // become the literal credential string. A dir without a models.json is
      // legal (built-in providers auth from the dir's own auth storage), and a
      // present-but-broken file fails the run here, loudly.
      const operatorModels = join(this.opts.persistentAgentDir, 'models.json')
      if (existsSync(operatorModels)) {
        const text = readFileSync(operatorModels, 'utf8')
        const parsed = parsePrimeModelsJson(text, operatorModels)
        apiKeyEnv = primeApiKeyEnv(parsed, process.env)
        if (provider !== undefined) {
          assertPrimeProviderApiKeyForwarded(parsed, provider, process.env, operatorModels)
        }
      }
    }

    const socketDir = mkdtempSync(join(tmpdir(), 'prime-sock-'))
    const cleanupSocketDir = (): void => {
      try { rmSync(socketDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    return {
      home,
      agentDir,
      sessionArtifactDir,
      promptDir,
      daemonSocketPath: join(socketDir, 'd.sock'),
      socketDir,
      apiKeyEnv,
      cleanup: (): void => {
        cleanupSocketDir()
        if (ephemeral) {
          try { rmSync(base, { recursive: true, force: true }) } catch { /* best effort */ }
        }
      },
    }
  }
}

/**
 * prime-agent 0.10.5 serves each run from a daemon it starts at the run's socket, in a session of its own, so the
 * daemon outlives the ACP process the Bridge stops, keeps running, and keeps the session's runtime lease: the
 * session's next run is refused ("This session is currently open in another Rust build of Prime Agent"). A run
 * ends by shutting its daemon down at that socket; `--force` also stops a worker that does not answer.
 */
async function shutdownPrimeDaemon(bin: string, socketPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!existsSync(socketPath)) return
  await new Promise<void>((resolve) => {
    // `shutdown` takes its daemon from the environment only (0.10.5 refuses `--daemon-socket` there).
    execFile(bin, ['shutdown', '--force', '--json'], { env: { ...env, PRIME_AGENT_DAEMON_SOCKET: socketPath }, timeout: 15_000 }, () => resolve())
  })
}

/** Preserve a single user task exactly; serialize only genuine multi-message input. */
function buildPromptText(messages: ChatMessage[]): string {
  const parts = messages.flatMap((message) => {
    if (message.role === 'system') return []
    const text = contentToText(message.content)
    return text ? [{ role: message.role, text }] : []
  })
  if (parts.length === 1 && parts[0]?.role === 'user') return parts[0].text
  return parts
    .map(({ role, text }) => {
      const prefix = role === 'user' ? 'User: ' : role === 'assistant' ? 'Assistant: ' : `${role}: `
      return `${prefix}${text}`
    })
    .join('\n\n')
}

/**
 * The running token totals of one run's prime session, from its session files: prime-agent's ACP surface reports
 * no usage, and writes each model call's usage on that call's assistant message row. The session dir is the run's
 * own, so its root files are this session's; a subagent's calls are in `session-artifacts/<root id>/` below the
 * agent dir (or beside the session dir), however deep, and in no root file.
 */
async function primeSessionUsage(home: ProvisionedPrimeHome): Promise<AcpUsage | undefined> {
  const totals: Required<AcpUsage> = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 }
  let calls = 0
  const entries = async (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => [])
  const scan = async (file: string): Promise<void> => {
    for (const line of (await readFile(file, 'utf8').catch(() => '')).split('\n')) {
      let row: { type?: unknown; message?: { role?: unknown } } | undefined
      try { row = JSON.parse(line) as typeof row } catch { continue }
      if (row?.type !== 'message' || row.message?.role !== 'assistant') continue
      for (const receipt of piUsageReceiptsFromEvent({ message: row.message })) {
        calls += 1
        totals.inputTokens += receipt.input ?? 0
        totals.outputTokens += receipt.output ?? 0
        totals.thoughtTokens += receipt.reasoning ?? 0
        totals.cachedReadTokens += receipt.cacheRead ?? 0
        totals.cachedWriteTokens += receipt.cacheWrite ?? 0
      }
    }
  }
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await entries(dir)) {
      const path = join(dir, entry.name)
      if (entry.isDirectory() && depth < 16) await walk(path, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) await scan(path)
    }
  }
  const artifactRoots = new Set([resolve(home.agentDir, 'session-artifacts'), resolve(home.sessionArtifactDir, '..', 'session-artifacts')])
  for (const entry of await entries(home.sessionArtifactDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    await scan(join(home.sessionArtifactDir, entry.name))
    for (const root of artifactRoots) await walk(join(root, entry.name.slice(0, -'.jsonl'.length)), 0)
  }
  return calls > 0 ? totals : undefined
}
