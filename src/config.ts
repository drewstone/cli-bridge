/**
 * Config — env-driven, validated at startup.
 *
 * One principle: the server refuses to start in an unsafe configuration.
 * Specifically, a non-loopback bind without a bearer check is a hard fail,
 * not a warning — an accidental open proxy to your personal subscription
 * keys is the failure mode we refuse to allow.
 */

import { JAIL_RO_PATHS_ENV, JAIL_RW_PATHS_ENV, jailFloor, parseJailNetwork, parseJailPathList, parseRelayAllow } from './jail/resolve-spec.js'
import { defaultChangeLedgerDir } from './change-ledger/recorder.js'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { NativeLaunch } from './backends/live-session-native.js'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

const maxExecutionTimeoutMs = 2_147_483_647
export const maxCodexSubscriptionTurnMs = 4 * 60 * 60 * 1000

/** Native harness identities only; model selection and seat syntax belong to agent-interface. */
export const localHarnesses = [
  ['claude', 'claude-code', 'claude auth login', ['auth', 'status', '--json'], 'anthropic'],
  ['codex', 'codex', 'codex login', ['login', 'status'], 'openai'],
  ['opencode', 'opencode', 'opencode auth login', ['auth', 'list', '--pure'], null],
  ['kimi', 'kimi-code', 'kimi login', ['--version'], 'moonshot'],
  ['gemini', 'gemini', 'gemini', ['--version'], 'google'],
  ['pi', 'pi', 'pi', ['auth', 'check', '--provider', 'openai-codex', '--json', '--no-refresh'], null],
] as const

/**
 * A wire agent's routing entry: the Bridge's key for it, its harness id, its registry row's binary, and the
 * kind of its row's session wire the Bridge drives.
 */
function wireHarness<const Name extends string, const Harness extends keyof typeof HARNESS_ROWS, const Wire extends WireKind>(
  name: Name, harness: Harness, wire: Wire,
) {
  return [name, harness, HARNESS_ROWS[harness].names.binary, wire] as const
}
/** A session wire the Bridge opens through the shared clients (backends/live-session-native.ts). */
type WireKind = NativeLaunch['kind']

/**
 * Agents each run as one WireBackend from their registry row's session wire: backend name (the model id and
 * the `<NAME>_BIN` variable), harness id, default binary (the registry row's), and the wire kind. A harness
 * whose row names a session wire the shared clients speak becomes a backend by one entry here
 * (`wireAgentLaunch` in backends/wire-backend.ts builds its launch).
 */
export const wireHarnesses = [
  wireHarness('hermes', 'hermes', 'acp'),
  wireHarness('copilot', 'github-copilot', 'acp'),
  wireHarness('qwen', 'qwen-code', 'acp'),
  wireHarness('grok', 'grok', 'acp'),
  wireHarness('dsh', 'deepseek-harness', 'acp'),
  wireHarness('goose', 'goose', 'acp'),
  wireHarness('droid', 'factory-droids', 'droid-jsonrpc'),
  wireHarness('amp', 'amp', 'claude-stream'),
] as const
export type WireHarnessName = typeof wireHarnesses[number][0]

/**
 * Backend names a caller may still select that another backend now serves: Cursor's CLI runs Grok's
 * agent-host, so `cursor` (BRIDGE_BACKENDS and the `cursor/<model>` route) reaches the grok backend.
 */
export const backendAliases: Readonly<Record<string, WireHarnessName>> = { cursor: 'grok' }

/**
 * Agents run one process per turn (OneShotBackend): backend key (the `<KEY>_BIN` variable), harness id,
 * default binary. How each one starts and is read is in backends/one-shot-agents.ts.
 *
 * nanocode's binary is `nanocode`, its registry row's name and the only name agent-container installs. Its
 * documented `nc` alias is not used: on a host without nanocode, `nc` is netcat, which the Bridge would
 * report as an installed nanocode terminal and then start.
 */
export const oneShotHarnesses = [
  ['nanocode', 'nanocode', 'nanocode'],
] as const
export type OneShotHarnessName = typeof oneShotHarnesses[number][0]

/**
 * Local drivers registered by the server. This is routing metadata, not proof
 * of installation, authentication, model availability or profile capabilities.
 * Consumers must still use the selected driver's admission contract.
 */
export const localBackends = [
  ...localHarnesses.map(([name, harness]) => ({ name, harness, kind: 'native' as const })),
  ...wireHarnesses.map(([name, harness]) => ({ name, harness, kind: 'wire' as const })),
  ...oneShotHarnesses.map(([name, harness]) => ({ name, harness, kind: 'one-shot' as const })),
  { name: 'exo', harness: 'exo', kind: 'exo' },
  { name: 'openclaw', harness: 'openclaw', kind: 'openclaw' },
  { name: 'prime', harness: 'prime', kind: 'prime' },
] as const

type NativeHarnessConfig = {
  [Key in typeof localHarnesses[number][0] as `${Key}Bin`]: string
} & { [Key in typeof localHarnesses[number][0] as `${Key}TimeoutMs`]: number }
type WireHarnessConfig = { [Key in WireHarnessName | OneShotHarnessName as `${Key}Bin`]: string }

/** Operator assertion only; never accepted from a request or exposed as a capability key. */
export const JAIL_HOST_EGRESS_ENV = 'BRIDGE_JAIL_HOST_EGRESS_ENFORCED'
export const JAIL_OUTER_PROXY_ENV = 'BRIDGE_JAIL_OUTER_PROXY_ENFORCED'
export function hostEnforcesJailEgress(env: NodeJS.ProcessEnv): boolean {
  return env[JAIL_HOST_EGRESS_ENV] === '1'
}
export function outerProxyEnforcesJailEgress(env: NodeJS.ProcessEnv): boolean {
  return env[JAIL_OUTER_PROXY_ENV] === '1'
}

/** Linux backend selection is operator-owned; bubblewrap remains the default. */
export const JAIL_BACKEND_ENV = 'BRIDGE_JAIL_BACKEND'
export type LinuxJailBackend = 'bwrap' | 'landlock'
/** Public operator network policy; execution code re-exports this single definition. */
export type JailNetwork = 'none' | 'router' | 'relay'
export function configuredJailBackend(env: NodeJS.ProcessEnv = process.env): LinuxJailBackend {
  const value = env[JAIL_BACKEND_ENV]
  if (value === undefined || value === '' || value === 'bwrap') return 'bwrap'
  if (value === 'landlock') return value
  throw new Error(`invalid ${JAIL_BACKEND_ENV}: expected bwrap|landlock`)
}

export interface Config extends NativeHarnessConfig, WireHarnessConfig {
  host: string
  port: number
  bearer: string | null
  dataDir: string
  /** Trusted server-owned capture root; null disables native/process capture. */
  rawCaptureDir?: string | null
  /** Opt-in worker isolation for durable streamed writes; FULL WAL semantics stay unchanged. */
  asyncDurableWrites: boolean
  backends: Set<string>
  /**
   * `BRIDGE_HOST_CONFIGURATION`. Absent or `isolated`, a retained session loads nothing of the host user's own
   * runner setup. `user` is the single-user Bridge: see {@link HostConfiguration}. Loopback binds only.
   */
  hostConfiguration?: HostConfiguration
  /**
   * `BRIDGE_INTERACTION_POLICY`. Set, the Bridge answers every retained session's prompts itself, whatever a session
   * or turn asked: see {@link OperatorInteractionPolicy}. Absent, each caller chooses.
   */
  interactionPolicy?: OperatorInteractionPolicy
  /**
   * `CLAUDE_BACKGROUND_HOLD_MS`. Longest a retained Claude turn stays open after its answer while background tasks it
   * started still run, so the turn Claude starts on its own when one ends is part of it. Absent, as long as they run.
   */
  claudeBackgroundHoldMs?: number
  /** Dedicated subscription consumers refuse API and unverified native routes. */
  subscriptionsOnly: boolean
  /** Exo, driven on its HTTP service (ExoBackend). */
  exoBin: string
  /** openclaw, driven via `openclaw agent --local` (OpenclawBackend). */
  openclawBin: string
  primeBin: string
  primeTimeoutMs: number
  /** Operator models.json materialized into every isolated prime agent dir. Null = none configured. */
  primeModelsJson: string | null
  /**
   * Operator-owned prime agent dir shared across runs — the explicit opt-in to
   * prime-agent's persistent self-modification state (harness_state.json rides
   * every future system prompt). Null = every run gets a fresh agent dir.
   */
  primePersistentAgentDir: string | null
  cliTimeoutMsDefault: number
  admission: {
    maxActive: number
    maxQueue: number
    queueTimeoutMs: number
    reservedActive: number
    bulkQueueTimeoutMs: number
  }
  /**
   * `x-tangle-client` prefixes admitted through the reserved lane. Matched on
   * the segment before `/`, so `pr-reviewer` covers `pr-reviewer/1`.
   */
  admissionReservedClients: string[]
  /**
   * Executor slot limits; see {@link ExecutorLimits}. `startServer` applies them to
   * this process's executors, which are process-wide because they protect one box.
   * Absent, the process environment sets them.
   */
  executors?: ExecutorLimits
  /**
   * When set, the `claudish` harness is registered and Claude Code is
   * spawned with ANTHROPIC_BASE_URL=<this> for `claudish/*` model ids.
   */
  claudishUrl: string | null
  /** Tangle sandbox-api base URL (e.g. https://sandbox.tangle.tools). When set + key present, the `sandbox` backend registers. */
  sandboxApiUrl: string | null
  /** Bearer for sandbox-api. Required for the sandbox backend. */
  sandboxApiKey: string | null
  /** Filesystem dir holding cataloged AgentProfile JSON files (one per profile, filename is the id). */
  sandboxProfilesDir: string
  /** Operator timeout fallback sent to sandbox-api when the caller omits one. Zero means none. */
  sandboxTimeoutMs: number
  /** `BRIDGE_JAIL_MODE`. A request may raise this floor, never lower it. */
  jailMode: 'off' | 'write-jail' | 'fs-jail'
  /** Explicit policy when the configured OS jail is unavailable. */
  jailFallback: 'deny' | 'warn'
  /** Trusted assertion that host policy supplies the Landlock transport’s missing egress isolation. */
  jailHostEgressEnforced?: boolean
  /** Trusted assertion that the host `HTTPS_PROXY` refuses private destinations for Landlock relays. */
  jailOuterProxyEnforced?: boolean
  /** Captured operator Linux backend; never accepted from request JSON. */
  jailBackend?: LinuxJailBackend
  /** `BRIDGE_JAIL_NETWORK`: default and ceiling for a spawn's egress (none < router < relay). Unset: default none, ceiling router. */
  jailNetwork?: JailNetwork
  /** Offline workers use cached packages. Interrupted OpenCode shells in x64 Linux namespaces drain their own descendants. */
  jailOfflineTools?: boolean
  /** `BRIDGE_IRON_PROXY_BIN`: agent-container's pinned iron-proxy, for `relay` spawns with proxySecrets. */
  ironProxyBin?: string
  /** `BRIDGE_PROXY_SECRET_COMMAND`: mints and revokes a proxySecrets credential per spawn (see jail/egress.ts). */
  proxySecretCommand?: string
  /** Hostnames from `BRIDGE_JAIL_RELAY_ALLOW`, spliced on relay only. Empty omits the field. */
  jailRelayAllow?: string[]
  /**
   * Default writable jail root from `BRIDGE_JAIL_ROOT`. Relative paths
   * resolve under the request cwd; absolute paths must stay inside it.
   * Null falls back to `<cwd>/.agent-home`. A per-request
   * `execution.jail.root` overrides this.
   */
  jailRoot: string | null
  /** Operator extra read-only binds for fs-jailed workers (`BRIDGE_JAIL_RO_PATHS`), validated at boot. */
  jailReadablePaths: string[]
  /** Operator extra writable binds for jailed workers (`BRIDGE_JAIL_RW_PATHS`), validated at boot. */
  jailWritablePaths: string[]
  /** Restrict extra writable binds to admitted profiles carrying this host-selected tag. */
  jailWritableProfileTag?: string
  /** OTLP span emission for chat requests. See {@link TraceConfig}. */
  trace: TraceConfig
  /**
   * The change ledger Bridge writes for each turn (`src/change-ledger/recorder.ts`): the directory holding
   * `changes.jsonl`. `BRIDGE_CHANGE_LEDGER=off` omits it; `CHANGE_LEDGER_DIR` names the directory, as it does for the hooks.
   */
  changeLedger?: { dir: string }
}

/**
 * Trace emission settings.
 *
 * On by default: the bridge is the only place every harness passes through, so a
 * bridge that has to be switched on to be observable is a bridge nobody has
 * traces for when they need them. The cost is bounded by `maxBytes * maxFiles`
 * on disk — 32 MiB unless configured — and one append per request.
 */
export interface TraceConfig {
  /** `BRIDGE_TRACE=off` disables emission entirely (the sink becomes a no-op). */
  enabled: boolean
  /** Active JSONL file. Rotated generations get `.1`, `.2`, … */
  file: string
  /** Rotate once the active file would exceed this. */
  maxBytes: number
  /** Generations retained, including the active file. */
  maxFiles: number
  /** Cap on TOOL spans per request; the observed count is still reported in full. */
  maxToolSpans: number
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

/** Shared listener safety for environment and embedded callers; only embedding permits port 0. */
export function assertListenerConfig(
  { host, port, bearer }: Pick<Config, 'host' | 'port' | 'bearer'>,
  ephemeral = false,
): void {
  if (!Number.isSafeInteger(port) || port < (ephemeral ? 0 : 1) || port > 65535) {
    throw new Error(`invalid BRIDGE_PORT: ${port}`)
  }
  if (!LOOPBACK.has(host) && !bearer?.trim()) {
    throw new Error(
      `BRIDGE_HOST is ${host} (not loopback) but BRIDGE_BEARER is not set. ` +
        'Refusing to start — an open proxy to your subscription keys is the ' +
        'one thing this tool must not accidentally do. Generate a bearer with ' +
        '`openssl rand -hex 32`, set BRIDGE_BEARER, and retry.',
    )
  }
}

/**
 * Whose runner setup a retained session loads.
 *
 * - `isolated` (the default): the caller provides every context source. The host user's settings, skills,
 *   subagents, hooks, MCP servers and memory files never reach the runner, so a shared or remote Bridge runs
 *   a profile the same way on every host.
 * - `user`: the runner starts as it does in the user's own terminal, with their settings, skills, subagents,
 *   hooks, MCP servers, global memory file and auto-memory. It exists for one person's local Bridge, so it is
 *   refused on any bind that is not loopback: a remote caller would otherwise run with this user's hooks, MCP
 *   credentials and memory.
 */
export type HostConfiguration = 'isolated' | 'user'

/** `user` hands a session the host user's own runner setup, so only a loopback listener may offer it. */
export function assertHostConfiguration(
  { host, hostConfiguration, jailMode }: Pick<Config, 'host' | 'hostConfiguration'> & Partial<Pick<Config, 'jailMode'>>,
): void {
  if (hostConfiguration !== 'user') return
  if (!LOOPBACK.has(host)) {
    throw new Error(
      `BRIDGE_HOST_CONFIGURATION=user needs a loopback BRIDGE_HOST, and BRIDGE_HOST is ${host}. ` +
        'This mode runs every retained session with the host user\'s own settings, hooks, MCP servers and memory; ' +
        'a Bridge other machines can reach keeps the isolated default.',
    )
  }
  if (jailMode !== undefined && jailMode !== 'off') {
    throw new Error(
      `BRIDGE_HOST_CONFIGURATION=user cannot run under BRIDGE_JAIL_MODE=${jailMode}: ` +
        'a jailed runner gets a jail home, which hides the user\'s own settings, hooks and memory.',
    )
  }
}

function parseHostConfiguration(value: string | undefined): HostConfiguration {
  const mode = value?.trim().toLowerCase() || 'isolated'
  if (mode !== 'isolated' && mode !== 'user') {
    throw new Error(`invalid BRIDGE_HOST_CONFIGURATION: ${JSON.stringify(value)} (expected isolated or user)`)
  }
  return mode
}

/**
 * Who answers a retained session's prompts when the operator decides it for the whole Bridge.
 *
 * A caller names `interaction_policy` per session and per turn, and a caller that names none gets `interactive`:
 * each prompt waits for someone to answer it. A Bridge nobody watches (a fleet lane's, a batch host's) has no
 * such person, and its callers change with every client release. The operator's policy is the server's own
 * decision, as `BRIDGE_HOST_CONFIGURATION` is: it overrides the session's and the turn's, and it is not part of a
 * session's create digest, which covers what the caller sent.
 *
 * - `unattended-allow`: a permission and a plan are granted; a question is declined.
 * - `unattended-deny`: every prompt is declined.
 */
export type OperatorInteractionPolicy = 'unattended-allow' | 'unattended-deny'

function parseInteractionPolicy(value: string | undefined): OperatorInteractionPolicy | undefined {
  const policy = value?.trim().toLowerCase() || 'interactive'
  if (policy === 'interactive') return undefined
  if (policy !== 'unattended-allow' && policy !== 'unattended-deny') {
    throw new Error(
      `invalid BRIDGE_INTERACTION_POLICY: ${JSON.stringify(value)} (expected interactive, unattended-allow or unattended-deny)`,
    )
  }
  return policy
}

export function anyBackendSpawnsOnHost(backends: Iterable<string>): boolean {
  return [...backends].some((name) => name !== 'sandbox')
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.BRIDGE_HOST ?? '127.0.0.1'
  // 3344 chosen to dodge common dev/services collisions: 8787 was hit
  // by other Hono dev servers, 4098 collided with the ADC sandbox-api
  // gateway in the wild. 3344 is unassigned on IANA + low-conflict.
  const port = Number.parseInt(env.BRIDGE_PORT ?? '3344', 10)
  const bearer = env.BRIDGE_BEARER?.trim() || null
  const dataDir = resolve(env.BRIDGE_DATA_DIR ?? './data')
  const backends = new Set(
    // Unset: `sandbox` joins only with its API settings, so the default cannot fail on a backend nobody configured.
    (env.BRIDGE_BACKENDS ?? `claude,kimi,gemini${env.SANDBOX_API_URL?.trim() && env.SANDBOX_API_KEY?.trim() ? ',sandbox' : ''}`)
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(name => backendAliases[name] ?? localBackends.find(backend => backend.harness === name)?.name ?? name),
  )

  assertListenerConfig({ host, port, bearer })
  const hostConfiguration = parseHostConfiguration(env.BRIDGE_HOST_CONFIGURATION)
  assertHostConfiguration({ host, hostConfiguration })
  const interactionPolicy = parseInteractionPolicy(env.BRIDGE_INTERACTION_POLICY)
  // A caller may own the process deadline through `execution.timeoutMs`.
  // Codex defaults to its bounded native subscription policy; explicit operator/request values win.
  const defaultTimeout = parseExecutionTimeoutMs('CLI_TIMEOUT_MS', env.CLI_TIMEOUT_MS, 0)
  for (const [key, value] of Object.entries(env)) {
    if ((key === 'BRIDGE_DEFAULT_EXECUTOR' || /^(CLAUDE|CODEX|KIMI|OPENCODE|GEMINI|GROK|PI)_EXECUTOR$/.test(key)) && value && value !== 'host') {
      throw new Error(`${key}: only host execution is supported`)
    }
    if (/^(CLAUDE|CODEX|KIMI|OPENCODE|GEMINI|GROK|PI)_DOCKER_/.test(key) && value) throw new Error(`${key}: Docker execution is no longer supported`)
  }
  if ((env.BRIDGE_NET_JAIL_MODE && env.BRIDGE_NET_JAIL_MODE !== 'off')
    || ['1', 'true', 'yes', 'on'].includes((env.WORKER_NET_JAIL ?? '').trim().toLowerCase())
    || env.BRIDGE_NET_JAIL_ALLOW?.trim()) throw new Error('net-jail is no longer supported')

  return {
    host,
    port,
    bearer,
    dataDir,
    rawCaptureDir: env.BRIDGE_RAW_CAPTURE_DIR?.trim() || null,
    asyncDurableWrites: parseOnOff('BRIDGE_ASYNC_DURABLE_WRITES', env.BRIDGE_ASYNC_DURABLE_WRITES, false),
    backends,
    hostConfiguration,
    ...(interactionPolicy ? { interactionPolicy } : {}),
    ...(env.CLAUDE_BACKGROUND_HOLD_MS ? { claudeBackgroundHoldMs: parseNonNegativeInt(env.CLAUDE_BACKGROUND_HOLD_MS, 0) } : {}),
    subscriptionsOnly: parseOnOff('BRIDGE_SUBSCRIPTIONS_ONLY', env.BRIDGE_SUBSCRIPTIONS_ONLY, false),
    ...Object.fromEntries(localHarnesses.flatMap(([name]) => [
      [`${name}Bin`, env[`${name.toUpperCase()}_BIN`] ?? name],
      [`${name}TimeoutMs`, parseExecutionTimeoutMs(`${name.toUpperCase()}_TIMEOUT_MS`, env[`${name.toUpperCase()}_TIMEOUT_MS`], name === 'codex' && !env.CLI_TIMEOUT_MS ? maxCodexSubscriptionTurnMs : defaultTimeout)],
    ])) as NativeHarnessConfig,
    ...Object.fromEntries([...wireHarnesses, ...oneShotHarnesses].map(([name, , bin]) => [`${name}Bin`, env[`${name.toUpperCase()}_BIN`] ?? bin])) as WireHarnessConfig,
    exoBin: env.EXO_BIN ?? 'exo',
    openclawBin: env.OPENCLAW_BIN ?? 'openclaw',
    primeBin: env.PRIME_BIN ?? 'prime-agent',
    primeTimeoutMs: parseExecutionTimeoutMs('PRIME_TIMEOUT_MS', env.PRIME_TIMEOUT_MS, defaultTimeout),
    ...parsePrimeStateConfig(env, backends),
    cliTimeoutMsDefault: defaultTimeout,
    admission: admissionConfig(env),
    admissionReservedClients: parseClientList(env.BRIDGE_HOST_CHAT_RESERVED_CLIENTS, ['pr-reviewer']),
    executors: executorLimitsFromEnv(env),
    claudishUrl: env.CLAUDISH_URL?.trim() || null,
    sandboxApiUrl: env.SANDBOX_API_URL?.trim() || null,
    sandboxApiKey: env.SANDBOX_API_KEY?.trim() || null,
    sandboxProfilesDir: resolve(env.SANDBOX_PROFILES_DIR ?? './profiles'),
    sandboxTimeoutMs: parseExecutionTimeoutMs('SANDBOX_TIMEOUT_MS', env.SANDBOX_TIMEOUT_MS, defaultTimeout),
    jailMode: jailFloor({ ...env, BRIDGE_JAIL_MODE: parseJailMode(env.BRIDGE_JAIL_MODE) }),
    jailHostEgressEnforced: hostEnforcesJailEgress(env),
    jailOuterProxyEnforced: outerProxyEnforcesJailEgress(env),
    jailBackend: configuredJailBackend(env),
    jailFallback: env.BRIDGE_JAIL_FALLBACK === 'warn' ? 'warn' : 'deny',
    ...optional('jailNetwork', parseJailNetwork(env.BRIDGE_JAIL_NETWORK, 'BRIDGE_JAIL_NETWORK')),
    ...optional('jailOfflineTools', parseOnOff('BRIDGE_JAIL_OFFLINE_TOOLS', env.BRIDGE_JAIL_OFFLINE_TOOLS, false) || undefined),
    ...optional('ironProxyBin', env.BRIDGE_IRON_PROXY_BIN?.trim() || undefined),
    ...optional('proxySecretCommand', env.BRIDGE_PROXY_SECRET_COMMAND?.trim() || undefined),
    ...optional('jailRelayAllow', (() => {
      const hosts = parseRelayAllow(env.BRIDGE_JAIL_RELAY_ALLOW)
      return hosts.length ? hosts : undefined
    })()),
    jailRoot: env.BRIDGE_JAIL_ROOT?.trim() || null,
    ...optional('jailWritableProfileTag', env.BRIDGE_JAIL_RW_PROFILE_TAG?.trim() || undefined),
    ...resolveJailPathLists(env),
    trace: parseTraceConfig(env, dataDir),
    ...(parseOnOff('BRIDGE_CHANGE_LEDGER', env.BRIDGE_CHANGE_LEDGER, true) ? { changeLedger: { dir: resolve(defaultChangeLedgerDir(env)) } } : {}),
  }
}

/**
 * Executor slot limits: how many host spawns run at once, and how long a
 * request waits for a slot before the bridge answers `executor_saturated`.
 *
 * `loadConfig` reads them into `Config.executors`, and `startServer` applies
 * them to the process-wide executor semaphores, so an embedding launcher sets
 * them through the config it already passes. A spawn before any server
 * started (seat and model discovery) reads them from the environment.
 */
export interface HostExecutorLimits {
  /** `BRIDGE_HOST_MAX_CONCURRENCY`, default 4: concurrent host spawns; 0 removes the bound. */
  maxConcurrency: number
  /** `BRIDGE_HOST_ACQUIRE_DEADLINE_MS`, default 60 s: the wait a request with no `execution.acquireTimeoutMs` gets. */
  acquireDeadlineMs: number
  /** `BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS`, default 15 min: the ceiling on a request's `execution.acquireTimeoutMs`. */
  maxAcquireDeadlineMs: number
}

export interface ScopedExecutorLimits {
  /** `CLI_BRIDGE_SCOPE_MAX_CONCURRENCY`, default 4: concurrent systemd-scoped spawns. */
  maxConcurrency: number
  /**
   * `CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY`, default min(2, max - 1): slots inside
   * `maxConcurrency` that only reserved-lane callers (`Config.admissionReservedClients`)
   * may occupy. A bridge with no reserved caller gives bulk work every slot with 0.
   */
  reservedConcurrency: number
  /** `CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS`, default 60 s. */
  acquireDeadlineMs: number
  /** `CLI_BRIDGE_SCOPE_MAX_ACQUIRE_DEADLINE_MS`, default 15 min. */
  maxAcquireDeadlineMs: number
}

export interface ExecutorLimits {
  /** The host executor, which also serves every spawn when no systemd user manager is reachable. */
  host: HostExecutorLimits
  /** The systemd-scoped executor on Linux. */
  scope: ScopedExecutorLimits
}

/**
 * The longest wait a slot timer can hold. Node fires a longer `setTimeout`
 * after 1 ms, so a larger deadline would refuse at once instead of waiting.
 */
export const MAX_ACQUIRE_DEADLINE_MS = 2_147_483_647

const DEFAULT_MAX_CONCURRENCY = 4
const DEFAULT_ACQUIRE_DEADLINE_MS = 60_000
/**
 * 15 minutes is the settle grace a supervisor already grants a worker child, and
 * a caller willing to spend it waiting for a slot loses nothing by waiting: the
 * slot frees or the caller learns the box is full, and neither costs a model call.
 */
const DEFAULT_MAX_ACQUIRE_DEADLINE_MS = 900_000

/**
 * Read every limit from the environment. A malformed or out-of-range value falls
 * back to its default, as each executor has always done, so a typo can never
 * remove a bound. A malformed reserved count refuses instead: guessing a lane
 * size would silently hand reviewer slots to bulk work or take them away.
 */
export function executorLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): ExecutorLimits {
  return { host: hostLimitsFromEnv(env), scope: scopeLimitsFromEnv(env) }
}

/** The host executor's limits alone, so a host-only spawn never reads, or refuses on, a scope setting. */
export function hostLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): HostExecutorLimits {
  const host: HostExecutorLimits = {
    maxConcurrency: hostInt(env, 'BRIDGE_HOST_MAX_CONCURRENCY', DEFAULT_MAX_CONCURRENCY, 0, Number.MAX_SAFE_INTEGER),
    acquireDeadlineMs: hostInt(env, 'BRIDGE_HOST_ACQUIRE_DEADLINE_MS', DEFAULT_ACQUIRE_DEADLINE_MS, 1, MAX_ACQUIRE_DEADLINE_MS),
    maxAcquireDeadlineMs: hostInt(env, 'BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS', DEFAULT_MAX_ACQUIRE_DEADLINE_MS, 1, MAX_ACQUIRE_DEADLINE_MS),
  }
  assertHostLimits(host)
  return host
}

/** The scoped executor's limits alone. */
export function scopeLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): ScopedExecutorLimits {
  const maxConcurrency = scopeInt(env, 'CLI_BRIDGE_SCOPE_MAX_CONCURRENCY', DEFAULT_MAX_CONCURRENCY, Number.MAX_SAFE_INTEGER)
  const scope: ScopedExecutorLimits = {
    maxConcurrency,
    reservedConcurrency: reservedInt(env, 'CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY', Math.min(2, maxConcurrency - 1)),
    acquireDeadlineMs: scopeInt(env, 'CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS', DEFAULT_ACQUIRE_DEADLINE_MS, MAX_ACQUIRE_DEADLINE_MS),
    maxAcquireDeadlineMs: scopeInt(env, 'CLI_BRIDGE_SCOPE_MAX_ACQUIRE_DEADLINE_MS', DEFAULT_MAX_ACQUIRE_DEADLINE_MS, MAX_ACQUIRE_DEADLINE_MS),
  }
  assertScopedLimits(scope)
  return scope
}

/** Refuse limits an executor cannot honour, naming the setting. Embedders may build limits by hand. */
export function assertExecutorLimits(limits: ExecutorLimits): void {
  assertHostLimits(limits.host)
  assertScopedLimits(limits.scope)
}

export function assertHostLimits(host: HostExecutorLimits): void {
  integerIn(host.maxConcurrency, 0, Number.MAX_SAFE_INTEGER, 'BRIDGE_HOST_MAX_CONCURRENCY')
  integerIn(host.acquireDeadlineMs, 1, MAX_ACQUIRE_DEADLINE_MS, 'BRIDGE_HOST_ACQUIRE_DEADLINE_MS')
  integerIn(host.maxAcquireDeadlineMs, 1, MAX_ACQUIRE_DEADLINE_MS, 'BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS')
}

export function assertScopedLimits(scope: ScopedExecutorLimits): void {
  integerIn(scope.maxConcurrency, 1, Number.MAX_SAFE_INTEGER, 'CLI_BRIDGE_SCOPE_MAX_CONCURRENCY')
  integerIn(scope.reservedConcurrency, 0, scope.maxConcurrency - 1, 'CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY')
  integerIn(scope.acquireDeadlineMs, 1, MAX_ACQUIRE_DEADLINE_MS, 'CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS')
  integerIn(scope.maxAcquireDeadlineMs, 1, MAX_ACQUIRE_DEADLINE_MS, 'CLI_BRIDGE_SCOPE_MAX_ACQUIRE_DEADLINE_MS')
}

function integerIn(value: number, minimum: number, maximum: number, setting: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`invalid ${setting}: ${value} — expected an integer in [${minimum}, ${maximum}]`)
  }
}

/** The host executor's parse: a canonical decimal integer in range, else the default. */
function hostInt(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: 0 | 1, maximum: number): number {
  const raw = env[name]
  if (!raw) return fallback
  const n = /^(0|[1-9][0-9]*)$/u.test(raw) ? Number(raw) : NaN
  return Number.isSafeInteger(n) && n >= minimum && n <= maximum ? n : fallback
}

/** The scoped executor's parse: any positive integer `Number` reads, in range, else the default. */
function scopeInt(env: NodeJS.ProcessEnv, name: string, fallback: number, maximum: number): number {
  const value = Number(env[name])
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback
}

function reservedInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`invalid ${name}: ${raw} — expected a non-negative integer`)
  }
  return value
}

/**
 * Retained trace bytes default to `DEFAULT_TRACE_MAX_BYTES * DEFAULT_TRACE_MAX_FILES`
 * = 32 MiB. Tracing stays on by default, so this ceiling is what an operator who
 * never configured it silently pays; it is sized to be unnoticeable on any disk
 * that can host a coding CLI rather than to a retention target. A span is a few
 * hundred bytes, so 32 MiB still holds tens of thousands of requests — long past
 * the point where an operator debugging a live bridge would have read them.
 * Raise `BRIDGE_TRACE_MAX_BYTES` / `BRIDGE_TRACE_MAX_FILES` for longer history.
 */
const DEFAULT_TRACE_MAX_BYTES = 16 * 1024 * 1024
const DEFAULT_TRACE_MAX_FILES = 2
const DEFAULT_TRACE_MAX_TOOL_SPANS = 512

function parseTraceConfig(env: NodeJS.ProcessEnv, dataDir: string): TraceConfig {
  return {
    enabled: parseOnOff('BRIDGE_TRACE', env.BRIDGE_TRACE, true),
    file: resolve(env.BRIDGE_TRACE_FILE?.trim() || join(dataDir, 'traces', 'spans.jsonl')),
    maxBytes: parsePositiveInt(env.BRIDGE_TRACE_MAX_BYTES, DEFAULT_TRACE_MAX_BYTES),
    maxFiles: parsePositiveInt(env.BRIDGE_TRACE_MAX_FILES, DEFAULT_TRACE_MAX_FILES),
    maxToolSpans: parseNonNegativeInt(env.BRIDGE_TRACE_MAX_TOOL_SPANS, DEFAULT_TRACE_MAX_TOOL_SPANS),
  }
}

/**
 * Boolean switch. Unrecognised values throw rather than defaulting, because a
 * typo silently leaving tracing on is exactly the surprise config validation
 * exists to prevent.
 */
function parseOnOff(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback
  const normalized = value.trim().toLowerCase()
  if (['on', '1', 'true', 'yes'].includes(normalized)) return true
  if (['off', '0', 'false', 'no'].includes(normalized)) return false
  throw new Error(`invalid ${name}: ${value} — expected on|off`)
}

/**
 * PRIME_MODELS_JSON / PRIME_PERSISTENT_AGENT_DIR — validated here so a broken
 * or ignored setting fails the start instead of the first request. Deep schema
 * validation of the models.json happens in the PrimeBackend constructor, which
 * shares the fork's own comment-tolerant parser.
 */
function parsePrimeStateConfig(
  env: NodeJS.ProcessEnv,
  backends: Set<string>,
): Pick<Config, 'primeModelsJson' | 'primePersistentAgentDir'> {
  const modelsJson = env.PRIME_MODELS_JSON?.trim() || null
  const persistentAgentDir = env.PRIME_PERSISTENT_AGENT_DIR?.trim() || null
  if (modelsJson && persistentAgentDir) {
    throw new Error(
      'PRIME_MODELS_JSON and PRIME_PERSISTENT_AGENT_DIR are both set — a persistent agent dir owns its own ' +
        'models.json, and materializing over it would silently clobber operator config. Unset one.',
    )
  }
  for (const [key, value] of [
    ['PRIME_MODELS_JSON', modelsJson],
    ['PRIME_PERSISTENT_AGENT_DIR', persistentAgentDir],
  ] as const) {
    if (value && !backends.has('prime')) {
      throw new Error(
        `${key} is set but "prime" is not in BRIDGE_BACKENDS — the setting would be ignored. ` +
          `Add prime to BRIDGE_BACKENDS, or remove ${key}.`,
      )
    }
  }
  if (modelsJson) {
    let stat
    try {
      stat = statSync(modelsJson)
    } catch {
      throw new Error(`invalid PRIME_MODELS_JSON: path does not exist: ${modelsJson}`)
    }
    if (!stat.isFile()) throw new Error(`invalid PRIME_MODELS_JSON: not a file: ${modelsJson}`)
  }
  if (persistentAgentDir) {
    if (!isAbsolute(persistentAgentDir)) {
      throw new Error(`invalid PRIME_PERSISTENT_AGENT_DIR: expected an absolute path, got ${persistentAgentDir}`)
    }
    let stat
    try {
      stat = statSync(persistentAgentDir)
    } catch {
      throw new Error(`invalid PRIME_PERSISTENT_AGENT_DIR: path does not exist: ${persistentAgentDir}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`invalid PRIME_PERSISTENT_AGENT_DIR: not a directory: ${persistentAgentDir}`)
    }
  }
  return {
    primeModelsJson: modelsJson ? resolve(modelsJson) : null,
    primePersistentAgentDir: persistentAgentDir ? resolve(persistentAgentDir) : null,
  }
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}

function parseJailMode(value: string | undefined): 'off' | 'write-jail' | 'fs-jail' {
  if (value === undefined || value === '') return 'off'
  if (value === 'off' || value === 'write-jail' || value === 'fs-jail') return value
  throw new Error(`invalid BRIDGE_JAIL_MODE: ${value} — expected off|write-jail|fs-jail`)
}

/**
 * Host-chat admission limits.
 *
 * `reservedActive` defaults to 2 because the PR reviewer issues exactly two
 * concurrent bridge calls per pull request (its value and usefulness agents);
 * a lane narrower than that re-queues the reviewer behind fleet traffic.
 *
 * `bulkQueueTimeoutMs` defaults to 240s: long enough to outlast a median host
 * call (measured p50 ≈ 137s for non-probe work) so bulk callers wait instead of
 * failing, short enough to stay under the 300s socket idle timeout our callers
 * use — past that, a rejection stops being a typed 503 and becomes a hang.
 */
function admissionConfig(env: NodeJS.ProcessEnv): Config['admission'] {
  const maxActive = parseNonNegativeInt(env.BRIDGE_HOST_CHAT_MAX_ACTIVE, 8)
  return {
    maxActive,
    maxQueue: parseNonNegativeInt(env.BRIDGE_HOST_CHAT_MAX_QUEUE, 16),
    queueTimeoutMs: parseNonNegativeInt(env.BRIDGE_HOST_CHAT_QUEUE_TIMEOUT_MS, 30_000),
    reservedActive: parseNonNegativeInt(
      env.BRIDGE_HOST_CHAT_RESERVED_ACTIVE,
      maxActive === 0 ? 0 : Math.min(2, maxActive - 1),
    ),
    bulkQueueTimeoutMs: parseNonNegativeInt(env.BRIDGE_HOST_CHAT_BULK_QUEUE_TIMEOUT_MS, 240_000),
  }
}

function parseClientList(value: string | undefined, fallback: string[]): string[] {
  if (value === undefined) return fallback
  return value.split(',').map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '')
}

const parsePositiveInt = (value: string | undefined, fallback: number): number => parseInteger(value, fallback, 1)
const parseNonNegativeInt = (value: string | undefined, fallback: number): number => parseInteger(value, fallback, 0)

function parseInteger(value: string | undefined, fallback: number, minimum: 0 | 1): number {
  if (value === undefined || value === '') return fallback
  const parsed = /^(0|[1-9][0-9]*)$/u.test(value) ? Number(value) : NaN
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`invalid ${minimum ? 'positive' : 'non-negative'} integer: ${value}`)
  }
  return parsed
}

function parseExecutionTimeoutMs(
  key: string,
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined || value === '') return fallback
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN
  if (!Number.isSafeInteger(parsed) || parsed > maxExecutionTimeoutMs) {
    throw new Error(`invalid ${key}: expected an integer from 0 to ${maxExecutionTimeoutMs}`)
  }
  return parsed
}

/**
 * BRIDGE_JAIL_RO_PATHS / BRIDGE_JAIL_RW_PATHS — parsed at boot so a malformed or unsafe path
 * refuses the bridge instead of one worker request. RO binds are inert unless the jail floor is
 * fs-jail; that case is a boot warning, not a refusal, because an env file may carry the list
 * for a bridge that toggles its floor per deploy.
 */
function resolveJailPathLists(env: NodeJS.ProcessEnv): Pick<Config, 'jailReadablePaths' | 'jailWritablePaths'> {
  const jailReadablePaths = parseJailPathList(env[JAIL_RO_PATHS_ENV], JAIL_RO_PATHS_ENV)
  const jailWritablePaths = parseJailPathList(env[JAIL_RW_PATHS_ENV], JAIL_RW_PATHS_ENV)
  if (jailReadablePaths.length > 0 && jailFloor(env) !== 'fs-jail') {
    console.warn(`${JAIL_RO_PATHS_ENV} is set but the jail floor is ${jailFloor(env)} — read-only extras apply only under fs-jail`)
  }
  return { jailReadablePaths, jailWritablePaths }
}
