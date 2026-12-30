/**
 * `GET /health` is liveness: it answers at once from what the Bridge already knows and never starts or waits on a
 * runner's `--version`. A first `/health` that measured every runner took 0.6 to 0.8 s of a cold start on a Tangle
 * Sandbox (`opencode --version` alone 347 ms), and every client that waits for a started Bridge waits for that answer.
 * Each backend row is the last verdict any probe observed (the model listing's, admission's, or a readiness read's),
 * with when it was measured; a runner nothing has probed yet reads `unknown`.
 *
 * `GET /health?ready=1` is readiness, the contract `/health` had before: bounded probes with per-probe provenance.
 * Healthy verdicts use the regular TTL; faults use a short negative TTL and one request-driven refresh. Warm fault
 * responses never wait for that refresh. `?force=1` waits for a fresh shared probe (and implies `ready=1`); disabling
 * caching restores fresh probes on every readiness request. A Bridge that predates the split ignores the query and
 * measures, so a reader that needs measured verdicts asks with `ready=1` and gets them from either.
 *
 * A runner that is signed out answers its version check and fails every turn, so both forms report it as an `error`
 * (`loginFault`). Only readiness turns 503 for it: restarting a live Bridge signs nobody in.
 */

import { getHeapStatistics } from 'node:v8'
import { Hono } from 'hono'
import type { BackendRegistry } from '../backends/registry.js'
import type { Backend, BackendHealth } from '../backends/types.js'
import { boundedProbe, loginFault, noteLoginStatus, probeInFlight, rememberedVerdict, rememberVerdict, resolveHealthProbeTimeoutMs, type RememberedVerdict } from '../backends/health.js'
import type { AdmissionGate } from '../admission.js'
import type { RunRegistry } from '../runs/registry.js'
import { hostExecutorSnapshot } from '../executors/host.js'
import { scopedHostExecutorSnapshot } from '../executors/scoped-host.js'

const DEFAULT_HEALTH_CACHE_MS = 30_000
const DEFAULT_HEALTH_NEGATIVE_CACHE_MS = 1_000

type ProbeBackend = (backend: Backend) => Promise<BackendHealth>
/** Asks the runner's own status command: how to sign in, null when it is signed in, undefined when it cannot tell. */
export type LoginReader = (backend: Backend, timeoutMs: number) => Promise<string | null | undefined>

export interface MountHealthOptions {
  /** Override cache TTL for tests; defaults to BRIDGE_HEALTH_CACHE_MS env or 30 s. */
  cacheMs?: number
  /** Override per-probe timeout for tests; defaults to BRIDGE_HEALTH_PROBE_TIMEOUT_MS env or 3.5 s. */
  probeTimeoutMs?: number
  /** Injectable now() for cache-TTL tests. */
  now?: () => number
  /** Injectable probe runner — tests bypass real `b.health()`. */
  probe?: ProbeBackend
}

/**
 * Heap pressure, reported so a caller can see the wall before it hits one.
 *
 * A bridge that dies of heap exhaustion gives an operator no warning at all —
 * memory growth produces no log line, and the first signal is a dead port that
 * takes every in-flight run with it. `used_pct` is what a fleet launcher checks
 * before dispatching a wave; `runs_retained` and `run_replay_bytes` say how
 * much of the heap the durable run registry is accountable for.
 */
/**
 * Executor-slot occupancy, so a launcher can gate admission BEFORE it spawns.
 *
 * The counts were only on `/metrics`, and a fleet launcher that watches
 * `/health` therefore dispatched into a full box and lost the spawn to an
 * acquire timeout. `in_flight`/`max` is the number to gate on; `queued` says
 * how many callers are already waiting for the same slots.
 *
 * A slot is held for the life of the spawned PROCESS. For a retained backend
 * (pi) that is one live SESSION, idle turns included — so `max` is a ceiling on
 * concurrent live sessions, not on concurrent turns. This route's own
 * `--version` probes hold no slot; they appear as `probes_in_flight`.
 */
function executorSnapshot(): Record<string, unknown> {
  return {
    ...hostExecutorSnapshot(),
    scoped_host: scopedHostExecutorSnapshot(),
  }
}

function memorySnapshot(runs?: RunRegistry): Record<string, unknown> {
  const usage = process.memoryUsage()
  const limit = getHeapStatistics().heap_size_limit
  return {
    heap_used_bytes: usage.heapUsed,
    heap_total_bytes: usage.heapTotal,
    heap_limit_bytes: limit,
    heap_used_pct: limit > 0 ? Math.round((usage.heapUsed / limit) * 1000) / 10 : null,
    rss_bytes: usage.rss,
    external_bytes: usage.external,
    ...(runs ? { runs_retained: runs.size(), run_replay_bytes: runs.retainedBytes() } : {}),
  }
}

export function mountHealth(
  app: Hono,
  deps: { registry: BackendRegistry; admission?: AdmissionGate; runs?: RunRegistry; readLogin?: LoginReader },
  options: MountHealthOptions = {},
): void {
  const cacheMs = options.cacheMs ?? resolveEnvMs('BRIDGE_HEALTH_CACHE_MS', DEFAULT_HEALTH_CACHE_MS)
  const negativeCacheMs = cacheMs > 0 ? resolveEnvMs('BRIDGE_HEALTH_NEGATIVE_CACHE_MS', DEFAULT_HEALTH_NEGATIVE_CACHE_MS) : 0
  const probeTimeoutMs = options.probeTimeoutMs ?? resolveHealthProbeTimeoutMs()
  const now = options.now ?? Date.now
  const probe = options.probe ?? ((b) => boundedProbe(b, probeTimeoutMs))
  const inFlight = new Map<string, Promise<RememberedVerdict>>()

  const probeFresh = (backend: Backend): Promise<RememberedVerdict> => {
    const existing = inFlight.get(backend.name)
    if (existing) return existing

    const pending = (async () => {
      const probedAt = now()
      const [health, login] = await Promise.all([probe(backend), deps.readLogin?.(backend, probeTimeoutMs).catch(() => undefined)])
      if (login !== undefined) noteLoginStatus(backend, login)
      const fresh = { probedAt, completedAt: now(), health }
      rememberVerdict(backend, fresh)
      return fresh
    })()
    inFlight.set(backend.name, pending)
    void pending.finally(() => {
      if (inFlight.get(backend.name) === pending) inFlight.delete(backend.name)
    }).catch(() => {})
    return pending
  }

  const reported = (b: Backend, { health, probedAt }: RememberedVerdict, cached: boolean): ReportedHealth => {
    const fault = health.state === 'ready' ? loginFault(b) : undefined
    return { ...health, ...(fault ? { state: 'error' as const, detail: fault } : {}), probed_at: new Date(probedAt).toISOString(), cached }
  }

  // Readiness: the remembered verdict while its TTL holds, otherwise a bounded probe shared with every other caller.
  const measured = async (b: Backend, force: boolean, ts: number): Promise<ReportedHealth> => {
    const cached = rememberedVerdict(b)
    if (!force && cached && cached.health.state !== 'ready' && negativeCacheMs > 0) {
      if (ts - cached.completedAt >= negativeCacheMs) void probeFresh(b).catch(() => {})
      return reported(b, cached, true)
    }
    const pending = inFlight.get(b.name)
    if (pending) return reported(b, await pending, false)
    // Successful verdicts keep their regular TTL; faults refresh above.
    if (!force && cached && cached.health.state === 'ready' && cacheMs > 0 && ts - cached.probedAt < cacheMs) {
      return reported(b, cached, true)
    }
    return reported(b, await probeFresh(b), false)
  }

  // Liveness: what is known now, measured by someone else. Nothing here starts a process.
  const remembered = (b: Backend): ReportedHealth | UnmeasuredHealth => {
    const verdict = rememberedVerdict(b)
    if (verdict) return reported(b, verdict, true)
    const measuring = inFlight.has(b.name) || probeInFlight(b)
    return { name: b.name, state: 'unknown',
      detail: `${measuring ? 'being measured' : 'not measured yet'}; GET /health?ready=1 ${measuring ? 'waits for' : 'measures'} it` }
  }

  app.get('/health', async (c) => {
    const force = c.req.query('force') === '1'
    const measure = force || c.req.query('ready') === '1'
    const ts = now()
    const backends = deps.registry.all()
    // Readiness runs every backend probe in parallel — independent CLIs have no shared resource that benefits from
    // serial execution, and `boundedProbe` enforces a per-backend ceiling, so the request returns within
    // ~probeTimeoutMs even in the worst case.
    const probes: Array<ReportedHealth | UnmeasuredHealth> = measure
      ? await Promise.all(backends.map((b) => measured(b, force, ts)))
      : backends.map(remembered)
    const any = probes.some((p, index) => p.state === 'ready' || (!measure && rememberedVerdict(backends[index]!)?.health.state === 'ready'))
    // Degraded means every backend has a verdict and none is ready. A runner nobody has measured yet leaves a live
    // Bridge `ok`: liveness never reports a fault it has not observed.
    const degraded = !any && probes.every((p) => p.state !== 'unknown')
    // `status` and the HTTP code are what a watchdog reads, and they are derived
    // from verdicts that may be remembered rather than measured — a bridge whose
    // last container was removed 5 s ago still answers ok/200 until the TTL
    // expires. Per-backend `cached`/`probed_at` made that visible to a reader who
    // inspects `backends[]`; these two fields make it visible to one who does
    // not. `?ready=1` measures and `?force=1` re-measures.
    const verdicts = probes.filter((p): p is ReportedHealth => p.state !== 'unknown')
    const cachedVerdicts = verdicts.some((p) => p.cached)
    const oldestProbedAt = verdicts
      .map((p) => p.probed_at)
      .sort()[0]
    return c.json({
      status: degraded ? 'degraded' : 'ok',
      /** True when at least one verdict behind `status` was not measured on this request. */
      cached_verdicts: cachedVerdicts,
      /** When the OLDEST verdict behind `status` was measured. Not the same as `ts`. */
      ...(oldestProbedAt ? { oldest_probed_at: oldestProbedAt } : {}),
      backends: probes,
      ...(deps.admission ? { admission: deps.admission.snapshot() } : {}),
      executor: executorSnapshot(),
      memory: memorySnapshot(deps.runs),
      ts: new Date(now()).toISOString(),
    }, degraded ? 503 : 200)
  })
}

/**
 * A backend verdict plus its own provenance. `probed_at` is when the verdict
 * was MEASURED, which is not the response's `ts`; `cached` says outright whether
 * this request re-measured. Without both, a caller cannot tell a live failure
 * from a remembered one.
 */
export interface ReportedHealth extends BackendHealth {
  probed_at: string
  cached: boolean
}

/** A registered backend no probe has reported on yet; only liveness (`/health` without `ready=1`) reports one. */
export interface UnmeasuredHealth {
  name: string
  state: 'unknown'
  detail: string
}

function resolveEnvMs(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return parsed
}
