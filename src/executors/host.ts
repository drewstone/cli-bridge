/**
 * Host spawner — node's `spawn` wrapped in a counting semaphore.
 *
 * Two layered protections:
 *   1. A cgroup this bridge creates for the command. SIGTERM still goes to
 *      the detached process group first. After that grace, cgroup.kill stops
 *      every process the tool started, including one that called setsid and
 *      left the group. When the process cannot create a cgroup, the command
 *      runs below a parent that outlives it (parented-command.ts), and what
 *      reparents to that is killed. A process group alone does not. Production evidence:
 *      9+ orphan `opencode run` processes reparented to PID 1 with elapsed
 *      > 24h, each 300-600 MB.
 *   2. Process-wide counting semaphore so parallel clients can't
 *      fork-bomb the host. Default cap 4; each `claude --print` is
 *      500MB-2GB resident, so 16 unchecked spawns OOM a 32GB box and
 *      sshd can't fork a login shell. This is the box-protection layer.
 *
 * A slot is held for the lifetime of the SPAWNED PROCESS, which for a retained
 * backend (pi) is the whole live SESSION — spawn to session termination,
 * including the idle time between turns. A runner that can continue its session
 * in a new process gives its slot up when another spawn waits (idle-places.ts);
 * for the others, size the cap at peak live sessions, not at peak concurrent turns.
 *
 * Limits: `HostExecutorLimits` in ../config.ts, read from the environment on
 * first use and replaced by `configureHostExecutor` when a server starts.
 */

import { type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { spawnCaptured as spawn } from './raw-capture.js'
import { LINEAGE_ENV_KEYS, withLineageEnv } from '../trace/lineage.js'
import { applyJail, effectiveNativeStore } from './jail-support.js'
import { IdlePlaces } from './idle-places.js'
import { createOwnedCgroup, type OwnedCgroup } from './owned-cgroup.js'
import { ParentedCommand, withParent } from './parented-command.js'
import { recordRunStop } from './run-stops.js'
import { killTree, processGroupExists, retryCleanupUntilSuccessful } from './process-tree.js'
import { ExecutorSaturatedError, type ExecutorSlot, type SpawnOpts, type SpawnResult, type Spawner } from './types.js'
import { assertHostLimits, hostLimitsFromEnv, type HostExecutorLimits } from '../config.js'

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
}

class HostSemaphore {
  private inFlight = 0
  private readonly waiters: Waiter[] = []
  /** A lowered bound drains held slots before it admits a waiter, so those must come back too. */
  readonly idle = new IdlePlaces(() => this.waiters.length && this.waiters.length + Math.max(0, this.inFlight - this.max))
  /** Cumulative counters for /metrics. */
  acquires = 0
  timeouts = 0

  private max = 0
  private acquireDeadlineMs = 0
  private maxAcquireDeadlineMs = 0

  constructor(limits: HostExecutorLimits) {
    this.configure(limits)
  }

  /**
   * Replace the limits in place. Held slots stay held; a raised bound admits
   * waiters at once, and a lowered one admits nothing new until enough release.
   * A waiter keeps the deadline it was queued with.
   */
  configure(limits: HostExecutorLimits): void {
    assertHostLimits(limits)
    this.max = limits.maxConcurrency
    this.acquireDeadlineMs = limits.acquireDeadlineMs
    this.maxAcquireDeadlineMs = limits.maxAcquireDeadlineMs
    while (this.waiters.length > 0 && (this.max === 0 || this.inFlight < this.max)) {
      const next = this.waiters.shift()!
      this.inFlight += 1
      next.resolve()
    }
  }

  /**
   * Wait for a slot, up to `requestedDeadlineMs` capped by the server maximum.
   *
   * The refusal is a typed capacity answer, not a spawn failure: it happens
   * before the child exists, so the caller can retry it with nothing lost.
   */
  async acquire(requestedDeadlineMs?: number, signal?: AbortSignal): Promise<void> {
    this.acquires += 1
    signal?.throwIfAborted()
    const deadlineMs = this.resolveDeadline(requestedDeadlineMs)
    if (this.max === 0 || this.inFlight < this.max) {
      this.inFlight += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter)
        if (idx < 0) return
        this.waiters.splice(idx, 1)
        waiter.reject(signal?.reason instanceof Error ? signal.reason : new Error('host acquire aborted'))
      }
      const finish = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        this.timeouts += 1
        waiter.reject(saturated('host', 'host-executor', this.inFlight, this.max, this.waiters.length, deadlineMs))
      }, deadlineMs).unref()
      const waiter: Waiter = {
        resolve: () => { finish(); resolve() },
        reject: (error) => { finish(); reject(error) },
      }
      this.waiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      else this.idle.reclaim()
    })
  }

  /** A request may shorten or lengthen the wait, never past the server cap. */
  resolveDeadline(requestedDeadlineMs?: number): number {
    if (requestedDeadlineMs === undefined) return this.acquireDeadlineMs
    return Math.max(1, Math.min(requestedDeadlineMs, this.maxAcquireDeadlineMs))
  }

  release(): void {
    // Hand the slot to the next waiter only while it is still within the bound:
    // a lowered bound drains held slots before it admits again.
    const next = this.max === 0 || this.inFlight <= this.max ? this.waiters.shift() : undefined
    if (next) {
      next.resolve()
      return
    }
    this.inFlight -= 1
  }

  snapshot(): HostExecutorSnapshot {
    return {
      in_flight: this.inFlight,
      max: this.max,
      queued: this.waiters.length,
      acquire_deadline_ms: this.acquireDeadlineMs,
      max_acquire_deadline_ms: this.maxAcquireDeadlineMs,
      acquires: this.acquires,
      timeouts: this.timeouts,
      probes_in_flight: hostProbes.inFlight,
      probes_started: hostProbes.started,
    }
  }
}

const hostProbes = { inFlight: 0, started: 0 }

/**
 * One saturation refusal, worded so the existing prose signature survives.
 *
 * Callers built retry loops on the exact shape
 * `(?:host-executor|scoped-host-executor|container-pool): acquire timeout after \d+ms`
 * before the typed fields existed, and those loops are still running, so
 * nothing may come between the executor name and that phrase. The
 * remedy sentence is gone on purpose: "reduce parallel callers" describes the
 * one-shot backends, and it is wrong for a retained backend whose slot is one
 * live session. The counts now say the same thing without asserting a cause,
 * and the body stays inside the 300-byte window a client reads it through.
 */
function saturated(
  executor: string,
  label: string,
  inFlight: number,
  max: number,
  queued: number,
  deadlineMs: number,
  /** Extra counts, appended INSIDE the parentheses so the prefix is unchanged. */
  detail?: string,
): ExecutorSaturatedError {
  const counts = `${detail ? `${detail}, ` : ''}in_flight=${inFlight}/${max}, queued=${queued}`
  return new ExecutorSaturatedError(
    executor,
    { in_flight: inFlight, max, queued, deadline_ms: deadlineMs },
    `${label}: acquire timeout after ${deadlineMs}ms (${counts})`,
  )
}

export interface HostExecutorSnapshot {
  in_flight: number
  max: number
  queued: number
  /** Default wait a request with no `execution.acquireTimeoutMs` gets. */
  acquire_deadline_ms: number
  /** Ceiling this executor applies to a request-supplied acquire deadline. */
  max_acquire_deadline_ms: number
  acquires: number
  timeouts: number
  /** Health probes running outside the slots above; see `SpawnOpts.probe`. */
  probes_in_flight: number
  probes_started: number
}

/** Shared by the scoped-host executor, whose refusal is the same condition. */
export { saturated as executorSaturatedError }

let processSemaphore: HostSemaphore | undefined

/**
 * This process's one host semaphore, built from the environment on first use.
 * Not at import: config.ts reaches this module through an import cycle, so its
 * limits are not yet initialized while this module loads.
 */
function hostSemaphore(): HostSemaphore {
  return processSemaphore ??= new HostSemaphore(hostLimitsFromEnv(process.env))
}

/**
 * Apply a server's host limits to this process's one host semaphore. The
 * semaphore protects the box, so it is process-wide: the server started last
 * sets the limits every spawn in this process sees.
 */
export function configureHostExecutor(limits: HostExecutorLimits): void {
  if (processSemaphore) processSemaphore.configure(limits)
  else processSemaphore = new HostSemaphore(limits)
}

/**
 * Wait until adopt() has moved this process, then replace it with the command. The wait reads the cgroup
 * with shell builtins and sleeps through the default PATH: the child's PATH names the request's tools, which
 * must not run here, before the jail, or stand in for grep and sleep.
 */
const CGROUP_HANDOFF = [
  'name=$CLI_BRIDGE_OWNED_CGROUP',
  'unset CLI_BRIDGE_OWNED_CGROUP',
  'moved() { while IFS= read -r line; do case $line in *"$name"*) return 0;; esac; done < /proc/self/cgroup; return 1; }',
  'until moved; do command -p sleep 0.02; done',
  'exec "$@"',
].join('; ')

let cachedTrackMode: 'cgroup' | 'reaper' | 'group' | undefined

/** Prefer a cgroup. A parent that takes in every orphan below it holds the command when mkdir is refused. */
function trackMode(): 'cgroup' | 'reaper' | 'group' {
  if (cachedTrackMode) return cachedTrackMode
  if (process.platform !== 'linux') {
    cachedTrackMode = 'group'
    return cachedTrackMode
  }
  try {
    const probe = createOwnedCgroup()
    probe.remove()
    cachedTrackMode = 'cgroup'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS' && code !== 'ENOSYS' && code !== 'ENOENT') {
      throw error
    }
    cachedTrackMode = 'reaper'
  }
  return cachedTrackMode
}

/**
 * One spawn's place in the host semaphore, taken before the process starts. `end` gives it back when the
 * process is gone. A probe holds no place and is only counted.
 */
async function takeHostPlace(opts: SpawnOpts): Promise<{ end(): void; slot?: ExecutorSlot }> {
  let ended = false
  if (opts.probe) {
    hostProbes.inFlight += 1
    hostProbes.started += 1
    return { end: () => { if (!ended) { ended = true; hostProbes.inFlight -= 1 } } }
  }
  await hostSemaphore().acquire(opts.acquireDeadlineMs, opts.signal)
  let held = true
  let resuming: Promise<boolean> | null = null
  const place = {}
  const giveBack = (): void => {
    if (!held) return
    held = false
    hostSemaphore().idle.gone(place)
    hostSemaphore().release()
  }
  return {
    end: () => { ended = true; giveBack() },
    slot: {
      park: () => { if (!resuming) giveBack() },
      offer: (runner) => { if (held) hostSemaphore().idle.offer(place, runner) },
      resume: (deadlineMs, signal) => {
        hostSemaphore().idle.withdraw(place)
        if (ended) return Promise.reject(new Error('the host process has exited and holds no executor slot'))
        if (held) return Promise.resolve(false)
        // One wait per parked place: a second caller joins it instead of taking a second place.
        return resuming ??= hostSemaphore().acquire(deadlineMs, signal).then(() => {
          resuming = null
          if (ended) {
            hostSemaphore().release()
            throw new Error('the host process exited while its turn waited for an executor slot')
          }
          held = true
          return true
        }, (error: unknown) => {
          resuming = null
          throw error
        })
      },
    },
  }
}

export const hostSpawner: Spawner = async (bin, args, opts) => {
  const place = await takeHostPlace(opts)
  let releaseRequested = false
  let jailCleanup: (() => Promise<void> | void) | undefined
  let child: ChildProcess | undefined
  let owned: OwnedCgroup | undefined
  let parented: ParentedCommand | undefined
  let stopPromise: Promise<void> | null = null
  const terminate = (): Promise<void> => {
    if (!child && !owned) return Promise.resolve()
    stopPromise ??= (async () => {
      const pid = child?.pid
      // The parent first: only it still finds a tool that called setsid.
      await parented?.stop()
      if (child) await killTree(child)
      if (owned) await owned.kill()
      const exit = child?.exitCode ?? 'none'
      const signal = child?.signalCode ?? 'none'
      if (pid !== undefined && process.platform !== 'win32' && processGroupExists(pid)) {
        throw new Error(`host process group ${pid} is still alive after termination (exit=${exit} signal=${signal})`)
      }
      if (owned?.populated()) {
        throw new Error(`owned cgroup ${owned.name} still has tasks after termination (exit=${exit} signal=${signal})`)
      }
      if (owned) {
        const emptied = owned
        owned = undefined
        // Nothing runs in it any more, so a directory that can't be removed yet is not a failed stop.
        try { emptied.remove() } catch { retryCleanupUntilSuccessful(() => emptied.remove()) }
      }
      if (pid !== undefined && process.platform === 'win32' && child?.exitCode === null && child?.signalCode === null) {
        throw new Error(`host process ${pid} termination is unconfirmed`)
      }
    })().catch((error) => {
      stopPromise = null
      throw error
    })
    return stopPromise
  }
  const cleanup = async (): Promise<void> => {
    await terminate()
    place.end()
    if (jailCleanup) await jailCleanup()
  }
  const release = (): void => {
    if (releaseRequested) return
    releaseRequested = true
    // Abort emits an error before the process group exits. Keep the capacity
    // slot until the owned group has stopped; retry jail cleanup separately.
    void cleanup().catch(() => retryCleanupUntilSuccessful(cleanup))
  }
  try {
    opts.signal?.throwIfAborted()
    // Wrap (bin, args) in the OS write-jail when a spec is present;
    // otherwise this is a pass-through and (bin, args, env) are unchanged.
    const jailed = await applyJail(bin, args, opts)
    jailCleanup = jailed.cleanup
    opts.signal?.throwIfAborted()
    const env = withLineageEnv(sanitizeHostEnv(jailed.env, opts.cwd, spawnPassthroughKeys(opts, jailed)), opts.lineageEnv)
    const nativeStore = effectiveNativeStore(opts, jailed, env)
    // Linux tracks the command by a cgroup the bridge creates. A tool that
    // calls setsid stays in that cgroup. When the cgroup cannot be created,
    // the command runs below a parent that a setsid tool is reparented to.
    // Elsewhere, the process group is the bound.
    const mode = trackMode()
    if (mode === 'cgroup') owned = createOwnedCgroup()
    const command = mode === 'cgroup'
      ? {
          bin: '/bin/sh',
          args: ['-c', CGROUP_HANDOFF, 'cli-bridge', jailed.bin, ...jailed.args],
          env: { ...(env ?? process.env), CLI_BRIDGE_OWNED_CGROUP: owned!.name },
        }
      : mode === 'reaper'
        ? { ...withParent(jailed.bin, jailed.args), env }
        : { bin: jailed.bin, args: jailed.args, env }
    const stdio = opts.stdio ?? ['ignore', 'pipe', 'pipe']
    // detached: true → child is the leader of a new process group whose
    // pgid equals its pid. We do NOT call child.unref() — the bridge still
    // owns the child for the lifetime of the chat() call.
    child = spawn(command.bin, command.args, {
      signal: opts.signal,
      stdio: mode === 'reaper' ? [...stdio, 'pipe'] : stdio,
      cwd: opts.cwd,
      env: command.env,
      detached: true,
    })
    let adopted = false
    recordRunStop(child, { probe: opts.probe, hostSocketsClosed: jailed.hostSocketsClosed }, async () => {
      await terminate()
      if (parented?.leftBehind()) throw new Error(`something below ${child?.pid} may still run after its parent ended`)
      return adopted ? 'emptied' : 'stopped'
    })
    // Attach before any wait. A fast helper failure emits 'exit' on nextTick.
    let spawnError: Error | null = null
    child.on('error', (err) => { spawnError = err })
    child.once('exit', release)
    child.once('error', release)
    if (mode === 'cgroup') {
      if (child.pid === undefined) throw new Error('host spawn did not return a pid to adopt')
      owned!.adopt(child.pid)
      adopted = true
    }
    if (mode === 'reaper') {
      if (child.pid !== undefined) parented = new ParentedCommand(child)
      // A fast exit is the command's result, even if it arrives before the
      // next event-loop turn.
      await once(child, 'spawn')
    }
    const result: SpawnResult = {
      child,
      effectiveNativeStore: nativeStore,
      terminate,
      release,
      spawnError: () => spawnError,
      ...(parented ? { leftBehind: () => parented!.leftBehind() } : {}),
      ...(place.slot ? { slot: place.slot } : {}),
      ...(jailed.exitStatusCarriesSignal ? { exitStatusCarriesSignal: true } : {}),
    }
    return result
  } catch (err) {
    release()
    throw err
  }
}
hostSpawner.executionEnvironment = 'host'

/** Diagnostics for /metrics and /health. */
export function hostExecutorSnapshot(): HostExecutorSnapshot {
  return hostSemaphore().snapshot()
}

/**
 * The wait this executor would grant for a requested acquire deadline.
 *
 * The chat route calls this to CAP a caller's `execution.acquireTimeoutMs`
 * once, at the wire boundary, so the resolved number is what the response and
 * the executor agree on.
 */
export function resolveHostAcquireDeadlineMs(requestedDeadlineMs?: number): number {
  return hostSemaphore().resolveDeadline(requestedDeadlineMs)
}

/**
 * How the operator's host reaches the network: its proxy and the certificate authorities it trusts.
 * A host behind a TLS-inspecting egress (a Tangle sandbox, a corporate proxy) needs both, or every
 * harness it starts fails its first provider call (`SELF_SIGNED_CERT_IN_CHAIN`). An unconfined child
 * reaches the network the way its host does; a jailed child gets only its jail's egress settings.
 * `NODE_TLS_REJECT_UNAUTHORIZED` is not here: turning verification off is never inherited.
 */
export const OPERATOR_TRANSPORT_ENV_KEYS = [
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
] as const

/** The exact names a spawn carries past the host allowlist: the backend's own, plus the host transport when unconfined. */
export function spawnPassthroughKeys(opts: Pick<SpawnOpts, 'envPassthroughKeys'>, command: { confined?: true }): readonly string[] {
  return command.confined ? opts.envPassthroughKeys ?? [] : [...(opts.envPassthroughKeys ?? []), ...OPERATOR_TRANSPORT_ENV_KEYS]
}

export function sanitizeHostEnv(
  env: NodeJS.ProcessEnv | undefined,
  cwd?: string,
  passthroughKeys: readonly string[] = [],
): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined

  const out: NodeJS.ProcessEnv = {}
  const passthrough = new Set(passthroughKeys)
  for (const key of BASE_HOST_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.length > 0) out[key] = value
  }

  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length === 0) continue
    if (exceedsHostEnvValueLimit(value)) continue
    // Trace-context keys pass only when they are NOT the daemon's own ambient
    // value. A backend that stamps per-request trace context (pi, from
    // `ChatRequest.childTrace`) produces a value the daemon env does not
    // hold, and that correlation must reach the child. A backend that spreads
    // the whole `process.env` (codex, opencode, kimi, gemini) copies the
    // BRIDGE's launch-time `TRACEPARENT` — e.g. from a traced shell that
    // restarted the daemon — and letting that through would parent every
    // child's spans under the bridge's own launch context instead of its
    // caller's trace. Same value as ambient = inherited, so it stays stripped.
    if (LINEAGE_ENV_KEYS.has(key)) continue
    if (TRACE_PROPAGATION_ENV_KEYS.has(key)) {
      if (process.env[key] !== value) out[key] = value
      continue
    }
    if (
      BASE_HOST_ENV_KEYS.has(key)
      || PROXIED_ENV_KEYS.has(key)
      || passthrough.has(key)
      || PROXIED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      out[key] = value
    }
  }

  // PWD must agree with the spawn cwd. The inherited value is the BRIDGE
  // daemon's cwd, and some CLIs resolve their working directory from $PWD
  // instead of getcwd() — opencode does, so a stale PWD makes the agent
  // operate (read/WRITE) in the bridge's own directory instead of the
  // request workspace, silently escaping every per-request cwd.
  if (cwd) out.PWD = cwd

  // A bridged harness answers an API caller (a judge, a reviewer, a probe), not
  // a person working in the bridge checkout. The host's coding-agent memory
  // hooks would inject memory into every call and write every transcript into
  // that checkout's memory bank: on 2026-10-06, 256 of the cli-bridge bank's
  // 259 documents were trace-assess judge calls. The hooks honor this switch.
  out.HINDSIGHT_DISABLE_HOOKS = '1'

  return out
}

/**
 * Ceiling on one env value this executor will carry to a child.
 *
 * Exported with {@link exceedsHostEnvValueLimit} so a backend that puts a
 * generated configuration in an env var can REFUSE the turn instead of running
 * it with that configuration silently dropped here. A dropped value is the
 * dangerous shape: the harness starts, falls back to its own defaults, and the
 * materialization receipt still names the profile whose limits never applied.
 */
export const MAX_ENV_VALUE_BYTES = 16_384

/** True when {@link sanitizeHostEnv} would drop this value for size. */
export function exceedsHostEnvValueLimit(value: string): boolean {
  return value.length > MAX_ENV_VALUE_BYTES
}

const BASE_HOST_ENV_KEYS = new Set([
  'HOME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'PWD',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'NVM_DIR',
  'PNPM_HOME',
])

/**
 * Trace-context vars a backend may stamp into a child env so the harness
 * joins its caller's trace: W3C `TRACEPARENT`, plus agent-runtime's legacy
 * `TRACE_ID` / `PARENT_SPAN_ID` fallback pair — the exact spellings its
 * `readTraceContextFromEnv` reads at child startup. Guarded in the filter
 * above: request-stamped values pass, the daemon's own ambient values never
 * do.
 */
const TRACE_PROPAGATION_ENV_KEYS = new Set([
  'TRACEPARENT',
  'TRACE_ID',
  'PARENT_SPAN_ID',
])

const PROXIED_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_OAUTH_TOKEN',
  'BRIDGE_BEARER',
  'CLI_BRIDGE_BEARER',
  'CURSOR_API_KEY',
  // Claude Code's tool search: `false` loads every MCP tool into each model request instead of deferring
  // it behind ToolSearch, for a model endpoint that cannot search first.
  'ENABLE_TOOL_SEARCH',
  'GEMINI_SYSTEM_MD',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'MCP_DIRECT_TOOLS',
  'MOONSHOT_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'TANGLE_API_KEY',
  'ZAI_API_KEY',
  'ZHIPU_API_KEY',
])

const PROXIED_ENV_PREFIXES = [
  'ANTHROPIC_',
  'CLAUDE_',
  'CODEX_',
  'CURSOR_',
  'KIMI_',
  'MOONSHOT_',
  'OPENAI_',
  'OPENCODE_',
  'PI_',
  // prime-agent's own knobs: PRIME_AGENT_CODING_AGENT_DIR (its only agent-dir
  // name), PRIME_AGENT_INTERNAL_LEGACY_OWNED_WORKER_FRONTEND (the no-daemon
  // contract) and the kernel venv controls. Dropping them left the agent dir
  // and daemon-avoidance the prime backend pins on the floor (cli-bridge#194).
  'PRIME_',
  'TANGLE_',
  'ZAI_',
  'ZHIPU_',
]
