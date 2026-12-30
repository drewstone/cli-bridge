import { statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import {
  describeCliExit,
  formatExecutorFindings,
  probeExecutorReadiness,
  type Spawner,
} from '../executors/types.js'
import type { Backend, BackendHealth, ChatRequest } from './types.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { LOGIN_REFUSED } from './harness-failure.js'

const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 3_500
const DEFAULT_RETAINED_HEALTH_PROBE_TIMEOUT_MS = 15_000
const DEFAULT_READY_CACHE_TTL_MS = 0

/**
 * Readiness is opt-in cached because a successful probe is safe to reuse only for a short operator-selected interval
 * (`BRIDGE_HEALTH_READY_CACHE_TTL_MS`). Failures are never cached. A Bridge keeps the cache beside its session store,
 * in its data directory's `probes.sqlite` (src/sessions/probe-records.ts), so a restart inside the interval reuses its
 * predecessor's versions; a probe outside any Bridge keeps it in memory.
 */
export interface ProbeRecordPort {
  read(key: string, since: number): { health: unknown; probedAt: number } | undefined
  write(key: string, health: unknown, probedAt: number, retiredBefore: number): void
}

function memoryProbeRecords(): ProbeRecordPort {
  const rows = new Map<string, { health: unknown; probedAt: number }>()
  return {
    read: (key, since) => { const row = rows.get(key); return row && row.probedAt > since ? row : undefined },
    write: (key, health, probedAt, retiredBefore) => {
      rows.set(key, { health, probedAt })
      for (const [stale, row] of rows) if (row.probedAt <= retiredBefore) rows.delete(stale)
    },
  }
}
const inMemory = memoryProbeRecords()
let probeRecords: ProbeRecordPort = inMemory

/** The Bridge's session store keeps successful probes; the returned function unbinds it. */
export function bindProbeRecords(records: ProbeRecordPort): () => void {
  probeRecords = records
  return () => { if (probeRecords === records) probeRecords = inMemory }
}

/**
 * A cached verdict answers only for the binary it measured: a host runner is identified by the file its name resolves
 * to, so an upgrade between two probes inside the TTL is measured again rather than reported at the old version.
 */
function probeKey(name: string, bin: string, args: readonly string[], spawner: Spawner): string {
  let file = 'unresolved'
  if (spawner.executionEnvironment === 'host') {
    const candidates = bin.includes('/') ? [resolve(bin)]
      : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((directory) => join(directory, bin))
    for (const candidate of candidates) {
      try {
        const found = statSync(candidate)
        if (!found.isFile()) continue
        file = `${candidate}:${found.ino}:${found.size}:${found.mtimeMs}`
        break
      } catch { /* not this directory */ }
    }
  }
  return JSON.stringify([name, bin, args, spawner.executionEnvironment ?? 'unknown', file])
}

function storedReadyHealth(value: unknown, name: string): BackendHealth | undefined {
  if (!value || typeof value !== 'object') return undefined
  const health = value as Record<string, unknown>
  if (health.name !== name || health.state !== 'ready') return undefined
  if (health.version !== undefined && typeof health.version !== 'string') return undefined
  if (health.detail !== undefined && typeof health.detail !== 'string') return undefined
  return { name, state: 'ready', ...(health.version !== undefined ? { version: health.version } : {}),
    ...(health.detail !== undefined ? { detail: health.detail } : {}) }
}

/**
 * The last verdict any caller observed for a backend: the model listing's probes, retained admission's, and
 * `/health?ready=1`'s. `/health` reports these without measuring, so its answer never waits on a runner.
 */
export interface RememberedVerdict {
  health: BackendHealth
  /** When the probe behind this verdict started. */
  probedAt: number
  completedAt: number
}
const rememberedVerdicts = new WeakMap<Backend, RememberedVerdict>()

/** The latest observation wins: a verdict replaces one that completed no later than it did. */
export function rememberVerdict(backend: Backend, verdict: RememberedVerdict): void {
  const prior = rememberedVerdicts.get(backend)
  if (!prior || prior.completedAt <= verdict.completedAt) rememberedVerdicts.set(backend, verdict)
}

export function rememberedVerdict(backend: Backend): RememberedVerdict | undefined {
  return rememberedVerdicts.get(backend)
}

/**
 * Why a runner that answers its version check cannot serve: its own status command says it is signed out, or its newest
 * turn was refused for that. A status command also counts a login that has since expired, so only a turn that works clears
 * what a turn said. Kept beside the verdict: a turn can bring its own credential, so this never refuses one.
 */
const loginFaults = new WeakMap<Backend, { status?: string; turn?: string }>()

/** `detail` is null when the status command found a login; one that was not there before is a new sign-in. */
export function noteLoginStatus(backend: Backend, detail: string | null): void {
  const known = loginFaults.get(backend)
  if (detail !== null) loginFaults.set(backend, { ...known, status: detail })
  else if (known?.status) loginFaults.delete(backend)
}

/**
 * Whether a turn ran on the one login this host holds for its runner. OpenCode, Pi and others hold a key per provider, and
 * Grok also runs Cursor's account, so one refused key does not sign them out; a turn in a sandbox, or on the caller's own
 * key or endpoint, never used the login.
 */
const ONE_LOGIN: ReadonlySet<string> = new Set(['claude-code', 'codex', 'github-copilot', 'qwen-code'])
function usesHostLogin(backend: Backend, req: ChatRequest): boolean {
  return ONE_LOGIN.has(backend.name) && req.execution?.kind !== 'sandbox' && !req.protectedModelCredential
    && !Object.keys(req.env ?? {}).some((name) => /_(?:BASE_URL|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|OAUTH_TOKEN)$/.test(name))
}

/** `failure` is the message a turn failed with, absent when it worked; a failure of another kind says nothing of the login. */
export function noteTurnLogin(backend: Backend, req: ChatRequest, failure?: string): void {
  if (!usesHostLogin(backend, req)) return
  if (failure === undefined) loginFaults.delete(backend)
  else if (LOGIN_REFUSED.test(failure)) loginFaults.set(backend, { ...loginFaults.get(backend),
    turn: `its turn at ${new Date().toISOString()} was refused because it is signed out; sign it in again, and the next turn that works clears this` })
}

export function loginFault(backend: Backend): string | undefined {
  const fault = loginFaults.get(backend)
  return fault?.status ?? fault?.turn
}

/** Whether a shared probe of `backend` is running now. */
export function probeInFlight(backend: Backend): boolean {
  const active = activeBackendProbes.get(backend)
  return active !== undefined && !active.settled
}

function readyCacheTtlMs(): number {
  const raw = process.env.BRIDGE_HEALTH_READY_CACHE_TTL_MS
  if (raw === undefined) return DEFAULT_READY_CACHE_TTL_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_READY_CACHE_TTL_MS
}

/** Run one backend health probe with a bounded caller-owned wait. */
export async function boundedProbe(
  backend: Backend,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BackendHealth> {
  let active = activeBackendProbes.get(backend)
  if (!active) {
    const controller = new AbortController()
    const created: ActiveBackendProbe = {
      controller,
      promise: undefined as unknown as Promise<BackendHealth>,
      waiters: 0,
      settled: false,
    }
    const promise = Promise.resolve()
      .then(async () => await backend.health(controller.signal))
      .catch((error): BackendHealth => ({
        name: backend.name,
        state: 'error',
        detail: error instanceof Error ? error.message : String(error),
      }))
      .finally(() => {
        created.settled = true
        if (activeBackendProbes.get(backend) === created) activeBackendProbes.delete(backend)
      })
    created.promise = promise
    active = created
    activeBackendProbes.set(backend, created)
  }

  active.waiters += 1
  const probedAt = Date.now()
  const remember = (health: BackendHealth): BackendHealth => {
    // A caller that gave up learned nothing about the backend.
    if (!signal?.aborted) rememberVerdict(backend, { health, probedAt, completedAt: Date.now() })
    return health
  }
  let waiterReleased = false
  const releaseWaiter = (): void => {
    if (waiterReleased) return
    waiterReleased = true
    active!.waiters -= 1
    // The aborted probe stays registered until its process is gone, so a
    // caller arriving during the kill grace shares it instead of spawning a
    // second `--version` beside a wedged one.
    if (active!.waiters === 0 && !active!.settled) {
      active!.controller.abort(new Error('health probe has no waiting callers'))
    }
  }

  if (timeoutMs <= 0 && !signal) {
    try {
      return remember(await active.promise)
    } finally {
      releaseWaiter()
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  let interruptedAlready = false
  const interruption = new Promise<BackendHealth>((resolve) => {
    const stop = (detail: string): void => {
      if (interruptedAlready) return
      interruptedAlready = true
      resolve({ name: backend.name, state: 'error', detail })
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => stop(`health probe timed out after ${timeoutMs}ms`), timeoutMs)
      timer.unref?.()
    }
    if (signal) {
      onAbort = () => stop('health probe aborted by caller')
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    }
  })
  try {
    return remember(await Promise.race([active.promise, interruption]))
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    releaseWaiter()
  }
}

interface ActiveBackendProbe {
  controller: AbortController
  promise: Promise<BackendHealth>
  waiters: number
  settled: boolean
}

const activeBackendProbes = new WeakMap<Backend, ActiveBackendProbe>()

export function resolveHealthProbeTimeoutMs(): number {
  const raw = process.env.BRIDGE_HEALTH_PROBE_TIMEOUT_MS
  if (raw === undefined) return DEFAULT_HEALTH_PROBE_TIMEOUT_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_HEALTH_PROBE_TIMEOUT_MS
}

/** Retained admission tolerates CLI cold starts without weakening /health's watchdog. */
export function resolveRetainedHealthProbeTimeoutMs(): number {
  const raw = process.env.BRIDGE_RETAINED_HEALTH_PROBE_TIMEOUT_MS
  if (raw === undefined) return DEFAULT_RETAINED_HEALTH_PROBE_TIMEOUT_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RETAINED_HEALTH_PROBE_TIMEOUT_MS
}

/**
 * Probe a CLI-backed agent's readiness by TAKING THE REQUEST PATH: the
 * executor's own cwd policy, its own mount assertions against a real slot, and
 * then `<bin> --version` in the directory a cwd-less request resolves to.
 *
 * A health check that does not exercise the request path is not a health check.
 * Measured on this host, before this function asked the executor anything:
 *
 *   - The probe spawned `<bin> --version` with NO cwd, so
 *     `assertDockerWorkspaceCwd` returned early and the workspace assertion
 *     every real request crosses was never reached. There was even a test
 *     asserting this ("still allows cwd-less calls, which is how /health probes
 *     run") — the probe took a path no request could take, and therefore could
 *     not detect the failure requests hit.
 *   - `--version` needs no credentials, so :3414 with per-slot volumes holding
 *     no auth.json answered `/health` 200 `ready` `version 1.18.9` while every
 *     request answered 502. The startup log knew — it printed the warning — and
 *     /health never learned.
 *   - Nothing re-checked the workspace bind or the credential mounts after
 *     startup, so a mount removed at hour three stayed invisible until traffic.
 *
 * So readiness is no longer a list of checks maintained here. It is delegated to
 * the executor, which is the only thing that knows the request path; a new
 * request-path assertion reaches /health without anyone remembering to add it.
 *
 * Verdicts: executor findings → `error` (with each finding's remedy), exit 0 →
 * `ready` (version = trimmed stdout), non-zero exit → `error`, spawn failure →
 * `unavailable`. The spawner lease is always released.
 *
 * A non-zero exit goes through `describeCliExit` so an executor-level failure
 * is named as one. /health reporting `exit 1: Error response from daemon: No
 * such container: 20e4aee6…` is what a swept pool container looked like for ten
 * days on this host: a container id, in a field the reader takes to be about
 * the CLI, with no statement of what to do about it.
 *
 * EVERY docker-capable backend must probe through here. claude, codex, kimi,
 * opencode and pi each carried their own byte-identical copy of this function,
 * so the first version of the diagnosis fix reached none of them and /health
 * still printed the raw daemon text — caught only by removing a container under
 * a live bridge. One implementation is the only way that stays fixed.
 */
export async function versionHealth(
  name: string,
  bin: string,
  spawner: Spawner,
  /** Extra context for the `ready` verdict, e.g. the base URL a proxy is using. */
  readyDetail?: string,
  signal?: AbortSignal,
  /** The probe; a CLI without `--version` (Exo) answers `--help`, and then reports no version. */
  probe: { args: readonly string[]; reportsVersion: boolean } = { args: ['--version'], reportsVersion: true },
): Promise<BackendHealth> {
  const ttl = readyCacheTtlMs()
  const key = ttl > 0 ? probeKey(name, bin, probe.args, spawner) : ''
  if (ttl > 0 && !signal?.aborted) {
    const stored = probeRecords.read(key, Date.now() - ttl)
    const health = stored && storedReadyHealth(stored.health, name)
    if (health) return health
  }
  let release = (): void => {}
  try {
    // The request path, taken first: a request that cannot resolve a cwd or
    // whose slot holds no credentials fails no matter what `--version` prints,
    // so reporting `ready` on the strength of `--version` alone is the defect.
    const readiness = await probeExecutorReadiness(spawner, signal)
    if (readiness.findings.length > 0) {
      return { name, state: 'error', detail: formatExecutorFindings(readiness.findings) }
    }
    const spawned = await spawner(bin, [...probe.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      probe: true,
      ...(signal ? { signal } : {}),
      // Spawn where a cwd-less REQUEST spawns. Passing no cwd is what let the
      // probe skip the executor's workspace assertion and run in the image's
      // own WORKDIR instead of the mount a request depends on.
      ...(readiness.cwd !== undefined ? { cwd: readiness.cwd } : {}),
    })
    release = spawned.release
    const child = spawned.child
    let onAbort: (() => void) | undefined
    const closed = await new Promise<{ code: number | null; stdout: string; stderr: string } | { spawnFailure: string } | { aborted: true }>((resolve) => {
      const stdout = new BoundedDiagnosticBuffer()
      const stderr = new BoundedDiagnosticBuffer()
      child.stdout?.on('data', (b) => { stdout.append(b) })
      child.stderr?.on('data', (b) => { stderr.append(b) })
      child.on('error', (err) => { resolve({ spawnFailure: err.message }) })
      child.on('close', (code) => {
        resolve({ code, stdout: stdout.render(), stderr: stderr.render() })
      })
      // Node's spawn `signal` sends SIGTERM to the leader only, and a wedged
      // `--version` that ignores it never closes. Stop the probe through the
      // executor's terminate, which kills the whole group and escalates.
      if (signal) {
        onAbort = () => { resolve({ aborted: true }) }
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
    })
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    // Node answers its own `signal` with an AbortError on the child before the
    // group is gone, so any abort, however reported, waits for terminate.
    if ('aborted' in closed || signal?.aborted) {
      await spawned.terminate?.().catch(() => {})
      return { name, state: 'error', detail: 'health probe aborted' }
    }
    if ('spawnFailure' in closed) {
      return { name, state: 'unavailable', detail: `spawn failed: ${closed.spawnFailure}` }
    }
    if (closed.code === 0) {
      // Some runners, including Prime Agent 0.7.0, write `--version` to stderr.
      // Exit status still owns readiness; use stderr only when stdout is empty.
      const version = probe.reportsVersion ? closed.stdout.trim() || closed.stderr.trim() || undefined : undefined
      const health: BackendHealth = {
        name,
        state: 'ready',
        version,
        ...(readyDetail ? { detail: readyDetail } : {}),
      }
      if (ttl > 0) {
        const now = Date.now()
        probeRecords.write(key, health, now, now - ttl)
      }
      return health
    }
    return {
      name,
      state: 'error',
      detail: await describeCliExit(spawned, bin, closed.code, closed.stderr || closed.stdout),
    }
  } catch (err) {
    return { name, state: 'unavailable', detail: (err as Error).message }
  } finally {
    release()
  }
}
