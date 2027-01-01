/** Process spawning, lifetime, and host admission contracts shared by native backends. */

import type { ChildProcess } from 'node:child_process'
import type { EffectiveNativeStore, JailSpec } from '../jail/types.js'
import type { IdleRunner } from './idle-places.js'

/** What the spawner produces. Compatible with node's ChildProcess. */
export type SpawnedChild = ChildProcess

/**
 * This executor cannot serve this request as configured — and no retry, backend
 * or model will change that; an operator has to change a setting.
 *
 * Typed rather than a plain Error so the route answers 501 with the message
 * instead of a generic 500: the distinction the caller needs is "the bridge is
 * not set up for this" versus "the bridge broke". The message always names the
 * setting to change.
 */
export class ExecutorConfigurationError extends Error {
  readonly code = 'executor_misconfigured' as const
  constructor(message: string) {
    super(message)
    this.name = 'ExecutorConfigurationError'
  }
}

/**
 * Every executor holds a counting semaphore that protects the box, and a
 * refusal by that semaphore is a CAPACITY answer, not a failure of the work.
 *
 * The refusal happens before the child exists, so provider dispatch provably
 * never started and the request is retry-safe with zero work lost. That fact
 * has to travel as a field. Measured 2026-08-22: two of six worker spawns died
 * on `acquire timeout after 60000ms (in_flight=4/4)`, the slots freed seconds
 * later, and the only machine-readable form of "safe to retry" was a regular
 * expression over that prose.
 */
export class ExecutorSaturatedError extends Error {
  readonly code = 'executor_saturated' as const
  /** The refusal happened before spawn, so no model call was made. */
  readonly providerDispatch = 'not_started' as const
  /** Capacity refusal, in the same field name the host admission gate uses. */
  readonly capacity = true as const
  /** Status a caller should treat this as, including on the SSE error frame. */
  readonly httpStatus = 429 as const

  constructor(
    /** Which semaphore refused: `host`, `scoped-host`, or `container-pool`. */
    readonly executor: string,
    readonly snapshot: ExecutorSaturationSnapshot,
    message: string,
  ) {
    super(message)
    this.name = 'ExecutorSaturatedError'
  }
}

/** The counts behind one saturation refusal, as the caller sees them. */
export interface ExecutorSaturationSnapshot {
  in_flight: number
  max: number
  queued: number
  /** The acquire deadline this request actually waited out. */
  deadline_ms: number
}

export interface SpawnOpts {
  /** Ask the real host spawner to retain this harness's effective native-home binding. */
  nativeStore?: EffectiveNativeStore['harness']
  /** Abort startup when the owning durable run is cancelled before spawn completes. */
  signal?: AbortSignal
  /** Working directory inside the executor's filesystem. */
  cwd?: string
  /** Env to set on the child. */
  env?: NodeJS.ProcessEnv
  /**
   * Exact names in `env` that the backend resolved for THIS request and that
   * must reach the child even though the host sanitizer's allowlist does not
   * know them — the apiKey variables a materialized models.json names, for
   * example. Exact names only, never prefixes; a name absent from `env` is
   * ignored. The sanitizer still drops everything else, so a backend that
   * spreads `process.env` gains nothing from it.
   */
  envPassthroughKeys?: readonly string[]
  /** Stdio config — defaults to ['ignore', 'pipe', 'pipe']. */
  stdio?: ['ignore' | 'pipe' | 'inherit', 'pipe' | 'inherit', 'pipe' | 'inherit']
  /** Sticky session id (Docker variant uses this to route to a warm slot). */
  sessionId?: string
  /**
   * Resolved write-jail spec for this spawn. When set, the host and
   * scoped-host spawners wrap `(bin, args)` via `applyJail` before
   * spawning and run the wrap's cleanup in `release()`. Absent/null = no
   * jail; the spawn is byte-identical to the unjailed path. Resolved by
   * the chat route (see `resolveJailSpec`); ignored by the Docker spawner,
   * which already provides container-level isolation.
   */
  jail?: JailSpec | null
  /**
   * Session lineage (`TANGLE_*`) for this spawn, from `ChatRequest.childLineage`. The host and
   * scoped-host spawners merge it OVER the sanitized env, because the sanitizer's allowlist drops
   * the daemon's own ambient `TANGLE_*` on purpose: a child's lineage is the request's, never the
   * bridge's. Absent/null = the env is byte-identical to the unstamped path.
   */
  lineageEnv?: Readonly<Record<string, string>> | null
  /**
   * Admission lane for this spawn. The scoped-host executor keeps
   * `reserved` slots free of `bulk` work so a merge-gating caller that already
   * cleared host admission is not starved again at the executor.
   */
  admissionClass?: 'reserved' | 'bulk'
  /**
   * How long this spawn may wait for an executor slot, in ms.
   *
   * Absent = the executor's own env default. The chat route resolves and CAPS
   * a caller's `execution.acquireTimeoutMs` before it reaches here, so an
   * executor never has to trust a request value.
   */
  acquireDeadlineMs?: number
  /**
   * A bounded health probe (`<bin> --version`), not a workload. The host and
   * scoped-host executors spawn it without a capacity slot, and the host
   * executor reports it as `probes_in_flight`: a
   * slot it held made `/health` count the bridge's own probes as load, and a
   * spawn preflight refused a box with no workload at all.
   */
  probe?: true
}

/**
 * A spawn's place in its executor's concurrency bound, for a process that outlives its work: a retained runner
 * between turns. The spawn holds the place when it returns.
 */
export interface ExecutorSlot {
  /** Give the place back while the process stays alive and idle. Does nothing when it is not held. */
  park(): void
  /**
   * Take a place again before the process works. Resolves true when the place had been given back and false
   * when it was still held. Waits and is refused like a spawn: `ExecutorSaturatedError` after the deadline.
   */
  resume(acquireDeadlineMs?: number, signal?: AbortSignal): Promise<boolean>
  /**
   * The process keeps its place but only waits for its next work: end it when somebody else waits for a place, the
   * longest idle one first. Holds until `resume`. Does nothing when the place is not held.
   */
  offer(runner: IdleRunner): void
}

export interface SpawnResult {
  child: SpawnedChild
  /** Present on the host and scoped-host executors for a workload spawn; absent for a probe and on executors that pool. */
  readonly slot?: ExecutorSlot
  readonly effectiveNativeStore?: EffectiveNativeStore
  /**
   * Terminate the executor-owned workload and wait until it cannot keep
   * running. Host executors kill the child process group; Docker executors
   * recycle the request's exclusive container slot because killing the local
   * `docker exec` client does not stop the process inside the container.
   *
   * Calls are idempotent. Backends MUST await this before `release()` and
   * before returning a terminal response.
   */
  terminate?(): Promise<void>
  /**
   * After `terminate`: whether something the command started may still run where no later call can find it.
   * Absent where `terminate` itself settles that, however often it is called.
   */
  leftBehind?(): boolean
  /**
   * Release the executor's resources (e.g. pool slot). MUST be called
   * exactly once when the backend's chat() call completes — success,
   * failure, or abort. The implementation is idempotent so double-call
   * is safe but unnecessary.
   */
  release(): void
  /**
   * Returns the spawn-time 'error' event captured by the spawner's
   * synchronous listener, or null if none. Backends MUST check this
   * after the await — Node fires spawn 'error' (ENOENT, EACCES) on
   * process.nextTick, which races the awaiter's microtask. The
   * spawner registers the listener synchronously to prevent uncaught
   * errors from crashing cli-bridge; the backend reads the captured
   * error here to surface it as a BackendError.
   */
  spawnError?(): Error | null
  /** Optional executor-specific diagnosis of a failed launch. */
  diagnoseExit?(exitCode: number | null, stderr: string): Promise<string | null>
  /**
   * The systemd scope unit that holds the whole process tree, when the executor made one.
   * Process groups do not bound a harness: Claude Code starts each Bash tool with setsid.
   */
  readonly scope?: string
  /** The child is a PID-namespace jail that reports the command's fatal signal N as exit 128+N. */
  readonly exitStatusCarriesSignal?: boolean
}

/** Describe a failed native child, preserving signal and diagnostic information. */
export async function describeCliExit(
  spawned: Pick<SpawnResult, 'diagnoseExit'>,
  label: string,
  exitCode: number | null,
  stderr: string,
  signal?: NodeJS.Signals | null,
): Promise<string> {
  let diagnosis: string | null = null
  try {
    diagnosis = (await spawned.diagnoseExit?.(exitCode, stderr)) ?? null
  } catch {
    // A diagnosis probe that fails must never replace the real failure with its
    // own; fall through to the raw exit message.
  }
  if (diagnosis) return `${label} could not run: ${diagnosis}`
  const status = exitCode === null ? `was killed by ${signal ?? 'a signal'}` : `exited ${exitCode}`
  return `${label} ${status}: ${stderr.slice(0, 300)}`
}

/**
 * One observation about an executor, with the action that fixes it.
 *
 * Shared by the startup preflight and the readiness probe so a condition
 * discovered in either place reads the same and carries its own remedy. A
 * finding whose message does not contain what to do about it just moves the
 * guessing somewhere else.
 */
export interface ExecutorFinding {
  /** Stable identifier for the check, e.g. 'auth-mount-credentials'. */
  check: string
  /** What was observed. */
  detail: string
  /** The concrete action that fixes it. */
  remedy: string
}

/** What an executor reports after TAKING the request path. */
export interface ExecutorReadiness {
  /**
   * The directory a request that names no cwd resolves to, under this
   * executor's own policy. A probe must spawn here, because this is where a
   * request spawns.
   */
  cwd: string | undefined
  /** Non-empty means a request would fail. Every entry carries its remedy. */
  findings: ExecutorFinding[]
}

export interface Spawner {
  (bin: string, args: string[], opts: SpawnOpts): Promise<SpawnResult>
  /** Resolve a requested working directory before materializing workspace files. */
  resolveCwd?(cwd: string | undefined): string | undefined
  /** Optional executor readiness probe. */
  probeRequestPath?(signal?: AbortSignal): Promise<ExecutorReadiness>
  /**
   * Isolation boundary the spawned CLI inhabits. Pi refuses an undeclared
   * executor because credential safety cannot depend on guessing its behavior.
   */
  executionEnvironment?: 'host' | 'test-double'
}

/**
 * Apply an executor's cwd policy before any workspace materialization.
 *
 * An executor that declares `resolveCwd` OWNS the answer, including the
 * no-cwd default and including `undefined` (docker: run in the image's own
 * WORKDIR). Only an executor with no policy — the host spawner — falls back to
 * the directory this process runs in.
 */
export function resolveSpawnerCwd(spawner: Spawner, cwd: string | undefined): string | undefined {
  if (spawner.resolveCwd) return spawner.resolveCwd(cwd)
  return cwd ?? process.cwd()
}

/**
 * Take the request path on behalf of a health probe.
 *
 * Two things happen here, in the order a request does them: the executor's cwd
 * policy runs (its refusal is a readiness finding, not an exception), and the
 * executor's own request-path probe runs against a real slot. The returned
 * `cwd` is what the probe must then spawn in — the same directory a cwd-less
 * request gets — so `/health` cannot pass through a door requests never use.
 */
export async function probeExecutorReadiness(spawner: Spawner, signal?: AbortSignal): Promise<ExecutorReadiness> {
  if (signal?.aborted) throw new Error('executor readiness probe aborted')
  if (spawner.probeRequestPath) return await spawner.probeRequestPath(signal)
  try {
    const readiness = { cwd: resolveSpawnerCwd(spawner, undefined), findings: [] }
    if (signal?.aborted) throw new Error('executor readiness probe aborted')
    return readiness
  } catch (error) {
    return { cwd: undefined, findings: [cwdPolicyFinding(error)] }
  }
}

/**
 * An executor that refuses to resolve a cwd-less request is not ready, and the
 * refusal already names the setting to change — so it is reported verbatim
 * rather than restated.
 */
export function cwdPolicyFinding(error: unknown): ExecutorFinding {
  const message = error instanceof Error ? error.message : String(error)
  return {
    check: 'executor-cwd-policy',
    detail: message,
    remedy: 'change the setting named above; a request with no cwd resolves through this same policy',
  }
}

/** One line per finding, so a caller reads the observation and its remedy together. */
export function formatExecutorFindings(findings: ExecutorFinding[]): string {
  return findings.map((f) => `[${f.check}] ${f.detail} — fix: ${f.remedy}`).join('; ')
}
