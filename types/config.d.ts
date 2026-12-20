/**
 * Config — env-driven, validated at startup.
 *
 * One principle: the server refuses to start in an unsafe configuration.
 * Specifically, a non-loopback bind without a bearer check is a hard fail,
 * not a warning — an accidental open proxy to your personal subscription
 * keys is the failure mode we refuse to allow.
 */
export declare const maxCodexSubscriptionTurnMs: number;
/** Native harness identities only; model selection and seat syntax belong to agent-interface. */
export declare const localHarnesses: readonly [readonly ['claude', 'claude-code', 'claude auth login', readonly ['auth', 'status', '--json'], 'anthropic'], readonly ['codex', 'codex', 'codex login', readonly ['login', 'status'], 'openai'], readonly ['opencode', 'opencode', 'opencode auth login', readonly ['auth', 'list', '--pure'], null], readonly ['kimi', 'kimi-code', 'kimi login', readonly ['--version'], 'moonshot'], readonly ['gemini', 'gemini', 'gemini', readonly ['--version'], 'google'], readonly ['pi', 'pi', 'pi', readonly ['auth', 'check', '--provider', 'openai-codex', '--json', '--no-refresh'], null]];
/**
 * Agents driven over ACP (AcpBackend): backend name (the model id and the `<NAME>_BIN` variable), harness
 * id, default binary (the registry row's). How each one starts and steers is its row's ACP launch.
 */
export declare const acpHarnesses: readonly [readonly ['hermes', 'hermes', string], readonly ['copilot', 'github-copilot', string], readonly ['qwen', 'qwen-code', string], readonly ['grok', 'grok', string], readonly ['dsh', 'deepseek-harness', string], readonly ['goose', 'goose', string]];
export type AcpHarnessName = typeof acpHarnesses[number][0];
/**
 * Backend names a caller may still select that another backend now serves: Cursor's CLI runs Grok's
 * agent-host, so `cursor` (BRIDGE_BACKENDS and the `cursor/<model>` route) reaches the grok backend.
 */
export declare const backendAliases: Readonly<Record<string, AcpHarnessName>>;
/**
 * Agents run one process per turn (OneShotBackend): backend key (the `<KEY>_BIN` variable), harness id,
 * default binary. How each one starts and is read is in backends/one-shot-agents.ts.
 */
export declare const oneShotHarnesses: readonly [readonly ['nanocode', 'nanocode', 'nc']];
export type OneShotHarnessName = typeof oneShotHarnesses[number][0];
/**
 * Local drivers registered by the server. This is routing metadata, not proof
 * of installation, authentication, model availability or profile capabilities.
 * Consumers must still use the selected driver's admission contract.
 */
export declare const localBackends: readonly [...({
    name: "claude" | "codex" | "gemini" | "kimi" | "opencode" | "pi";
    harness: "claude-code" | "codex" | "gemini" | "kimi-code" | "opencode" | "pi";
    kind: 'native';
} | {
    name: "copilot" | "dsh" | "goose" | "grok" | "hermes" | "qwen";
    harness: "deepseek-harness" | "github-copilot" | "goose" | "grok" | "hermes" | "qwen-code";
    kind: 'acp';
} | {
    name: "nanocode";
    harness: "nanocode";
    kind: 'one-shot';
})[], {
    readonly name: 'droid';
    readonly harness: 'factory-droids';
    readonly kind: 'droid';
}, {
    readonly name: 'exo';
    readonly harness: 'exo';
    readonly kind: 'exo';
}, {
    readonly name: 'openclaw';
    readonly harness: 'openclaw';
    readonly kind: 'openclaw';
}, {
    readonly name: 'prime';
    readonly harness: 'prime';
    readonly kind: 'prime';
}];
type NativeHarnessConfig = {
    [Key in typeof localHarnesses[number][0] as `${Key}Bin`]: string;
} & {
    [Key in typeof localHarnesses[number][0] as `${Key}TimeoutMs`]: number;
};
type AcpHarnessConfig = {
    [Key in AcpHarnessName | OneShotHarnessName as `${Key}Bin`]: string;
};
/** Operator assertion only; never accepted from a request or exposed as a capability key. */
export declare const JAIL_HOST_EGRESS_ENV = "BRIDGE_JAIL_HOST_EGRESS_ENFORCED";
export declare const JAIL_OUTER_PROXY_ENV = "BRIDGE_JAIL_OUTER_PROXY_ENFORCED";
export declare function hostEnforcesJailEgress(env: NodeJS.ProcessEnv): boolean;
export declare function outerProxyEnforcesJailEgress(env: NodeJS.ProcessEnv): boolean;
/** Linux backend selection is operator-owned; bubblewrap remains the default. */
export declare const JAIL_BACKEND_ENV = "BRIDGE_JAIL_BACKEND";
export type LinuxJailBackend = 'bwrap' | 'landlock';
/** Public operator network policy; execution code re-exports this single definition. */
export type JailNetwork = 'none' | 'router' | 'relay';
export declare function configuredJailBackend(env?: NodeJS.ProcessEnv): LinuxJailBackend;
export interface Config extends NativeHarnessConfig, AcpHarnessConfig {
    host: string;
    port: number;
    bearer: string | null;
    dataDir: string;
    /** Trusted server-owned capture root; null disables native/process capture. */
    rawCaptureDir?: string | null;
    /** Opt-in worker isolation for durable streamed writes; FULL WAL semantics stay unchanged. */
    asyncDurableWrites: boolean;
    backends: Set<string>;
    /** Dedicated subscription consumers refuse API and unverified native routes. */
    subscriptionsOnly: boolean;
    /** Factory Droid, driven on its streamed JSON-RPC mode (DroidBackend). */
    droidBin: string;
    /** Exo, driven on its HTTP service (ExoBackend). */
    exoBin: string;
    /** openclaw, driven via `openclaw agent --local` (OpenclawBackend). */
    openclawBin: string;
    primeBin: string;
    primeTimeoutMs: number;
    /** Operator models.json materialized into every isolated prime agent dir. Null = none configured. */
    primeModelsJson: string | null;
    /**
     * Operator-owned prime agent dir shared across runs — the explicit opt-in to
     * prime-agent's persistent self-modification state (harness_state.json rides
     * every future system prompt). Null = every run gets a fresh agent dir.
     */
    primePersistentAgentDir: string | null;
    cliTimeoutMsDefault: number;
    /**
     * `CLAUDE_BACKGROUND_HOLD_MS`. Longest a retained Claude turn stays open after its `result` while background
     * tasks it started still run, so the turn Claude starts on its own when one ends is part of it. Absent, 30 min
     * (`CLAUDE_BACKGROUND_HOLD_MS` in claude-native-session.ts).
     */
    claudeBackgroundHoldMs?: number;
    admission: {
        maxActive: number;
        maxQueue: number;
        queueTimeoutMs: number;
        reservedActive: number;
        bulkQueueTimeoutMs: number;
    };
    /**
     * `x-tangle-client` prefixes admitted through the reserved lane. Matched on
     * the segment before `/`, so `pr-reviewer` covers `pr-reviewer/1`.
     */
    admissionReservedClients: string[];
    /**
     * Executor slot limits; see {@link ExecutorLimits}. `startServer` applies them to
     * this process's executors, which are process-wide because they protect one box.
     * Absent, the process environment sets them.
     */
    executors?: ExecutorLimits;
    /**
     * When set, the `claudish` harness is registered and Claude Code is
     * spawned with ANTHROPIC_BASE_URL=<this> for `claudish/*` model ids.
     */
    claudishUrl: string | null;
    /** Tangle sandbox-api base URL (e.g. https://sandbox.tangle.tools). When set + key present, the `sandbox` backend registers. */
    sandboxApiUrl: string | null;
    /** Bearer for sandbox-api. Required for the sandbox backend. */
    sandboxApiKey: string | null;
    /** Filesystem dir holding cataloged AgentProfile JSON files (one per profile, filename is the id). */
    sandboxProfilesDir: string;
    /** Operator timeout fallback sent to sandbox-api when the caller omits one. Zero means none. */
    sandboxTimeoutMs: number;
    /** `BRIDGE_JAIL_MODE`. A request may raise this floor, never lower it. */
    jailMode: 'off' | 'write-jail' | 'fs-jail';
    /** Explicit policy when the configured OS jail is unavailable. */
    jailFallback: 'deny' | 'warn';
    /** Trusted assertion that host policy supplies the Landlock transport’s missing egress isolation. */
    jailHostEgressEnforced?: boolean;
    /** Trusted assertion that the host `HTTPS_PROXY` refuses private destinations for Landlock relays. */
    jailOuterProxyEnforced?: boolean;
    /** Captured operator Linux backend; never accepted from request JSON. */
    jailBackend?: LinuxJailBackend;
    /** `BRIDGE_JAIL_NETWORK`: default and ceiling for a spawn's egress (none < router < relay). Unset: default none, ceiling router. */
    jailNetwork?: JailNetwork;
    /** Offline workers use cached packages. Interrupted OpenCode shells in x64 Linux namespaces drain their own descendants. */
    jailOfflineTools?: boolean;
    /** `BRIDGE_IRON_PROXY_BIN`: agent-container's pinned iron-proxy, for `relay` spawns with proxySecrets. */
    ironProxyBin?: string;
    /** `BRIDGE_PROXY_SECRET_COMMAND`: mints and revokes a proxySecrets credential per spawn (see jail/egress.ts). */
    proxySecretCommand?: string;
    /** Hostnames from `BRIDGE_JAIL_RELAY_ALLOW`, spliced on relay only. Empty omits the field. */
    jailRelayAllow?: string[];
    /**
     * Default writable jail root from `BRIDGE_JAIL_ROOT`. Relative paths
     * resolve under the request cwd; absolute paths must stay inside it.
     * Null falls back to `<cwd>/.agent-home`. A per-request
     * `execution.jail.root` overrides this.
     */
    jailRoot: string | null;
    /** Operator extra read-only binds for fs-jailed workers (`BRIDGE_JAIL_RO_PATHS`), validated at boot. */
    jailReadablePaths: string[];
    /** Operator extra writable binds for jailed workers (`BRIDGE_JAIL_RW_PATHS`), validated at boot. */
    jailWritablePaths: string[];
    /** Restrict extra writable binds to admitted profiles carrying this host-selected tag. */
    jailWritableProfileTag?: string;
    /** OTLP span emission for chat requests. See {@link TraceConfig}. */
    trace: TraceConfig;
    /**
     * The change ledger Bridge writes for each turn (`src/change-ledger/recorder.ts`): the directory holding
     * `changes.jsonl`. `BRIDGE_CHANGE_LEDGER=off` omits it; `CHANGE_LEDGER_DIR` names the directory, as it does for the hooks.
     */
    changeLedger?: {
        dir: string;
    };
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
    enabled: boolean;
    /** Active JSONL file. Rotated generations get `.1`, `.2`, … */
    file: string;
    /** Rotate once the active file would exceed this. */
    maxBytes: number;
    /** Generations retained, including the active file. */
    maxFiles: number;
    /** Cap on TOOL spans per request; the observed count is still reported in full. */
    maxToolSpans: number;
}
/** Shared listener safety for environment and embedded callers; only embedding permits port 0. */
export declare function assertListenerConfig({ host, port, bearer }: Pick<Config, 'host' | 'port' | 'bearer'>, ephemeral?: boolean): void;
export declare function anyBackendSpawnsOnHost(backends: Iterable<string>): boolean;
export declare function loadConfig(env?: NodeJS.ProcessEnv): Config;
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
    maxConcurrency: number;
    /** `BRIDGE_HOST_ACQUIRE_DEADLINE_MS`, default 60 s: the wait a request with no `execution.acquireTimeoutMs` gets. */
    acquireDeadlineMs: number;
    /** `BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS`, default 15 min: the ceiling on a request's `execution.acquireTimeoutMs`. */
    maxAcquireDeadlineMs: number;
}
export interface ScopedExecutorLimits {
    /** `CLI_BRIDGE_SCOPE_MAX_CONCURRENCY`, default 4: concurrent systemd-scoped spawns. */
    maxConcurrency: number;
    /**
     * `CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY`, default min(2, max - 1): slots inside
     * `maxConcurrency` that only reserved-lane callers (`Config.admissionReservedClients`)
     * may occupy. A bridge with no reserved caller gives bulk work every slot with 0.
     */
    reservedConcurrency: number;
    /** `CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS`, default 60 s. */
    acquireDeadlineMs: number;
    /** `CLI_BRIDGE_SCOPE_MAX_ACQUIRE_DEADLINE_MS`, default 15 min. */
    maxAcquireDeadlineMs: number;
}
export interface ExecutorLimits {
    /** The host executor, which also serves every spawn when no systemd user manager is reachable. */
    host: HostExecutorLimits;
    /** The systemd-scoped executor on Linux. */
    scope: ScopedExecutorLimits;
}
/**
 * The longest wait a slot timer can hold. Node fires a longer `setTimeout`
 * after 1 ms, so a larger deadline would refuse at once instead of waiting.
 */
export declare const MAX_ACQUIRE_DEADLINE_MS = 2147483647;
/**
 * Read every limit from the environment. A malformed or out-of-range value falls
 * back to its default, as each executor has always done, so a typo can never
 * remove a bound. A malformed reserved count refuses instead: guessing a lane
 * size would silently hand reviewer slots to bulk work or take them away.
 */
export declare function executorLimitsFromEnv(env?: NodeJS.ProcessEnv): ExecutorLimits;
/** The host executor's limits alone, so a host-only spawn never reads, or refuses on, a scope setting. */
export declare function hostLimitsFromEnv(env?: NodeJS.ProcessEnv): HostExecutorLimits;
/** The scoped executor's limits alone. */
export declare function scopeLimitsFromEnv(env?: NodeJS.ProcessEnv): ScopedExecutorLimits;
/** Refuse limits an executor cannot honour, naming the setting. Embedders may build limits by hand. */
export declare function assertExecutorLimits(limits: ExecutorLimits): void;
export declare function assertHostLimits(host: HostExecutorLimits): void;
export declare function assertScopedLimits(scope: ScopedExecutorLimits): void;
export {};
