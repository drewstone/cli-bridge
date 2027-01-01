/**
 * Scoped host spawner — wraps node `spawn` in a transient systemd
 * `--user --scope` so the entire process tree lives in its own cgroup.
 *
 * Why this exists:
 *
 *   The default hostSpawner relies on `detached: true` + `kill(-pgid)`
 *   to reap the spawned CLI and its descendants. That works as long
 *   as descendants stay in the original process group. It does not
 *   work for grandchildren that call `setsid()` to escape — e.g.
 *   vitest workers, `pnpm dev` child servers, or test fixtures that
 *   intentionally install `process.on('SIGTERM', () => {})` and keep
 *   themselves alive with `setInterval(() => {}, 1000)`.
 *
 *   Production failure mode this addresses (2026-05-22 → 2026-05-23):
 *   LLM CLIs invoked via cli-bridge ran `pnpm test` inside PR
 *   review worktrees. The vitest children of those test runs
 *   detached into their own process groups, survived `killTree()`,
 *   and accumulated in the cli-bridge.service cgroup. Over ~36 hours
 *   the bridge's TasksMax saturated (766/768) and every subsequent
 *   spawn returned EAGAIN. The pr-reviewer aggregator published
 *   "⚠️ Review Failed — All review passes errored" on every open PR
 *   across six repos.
 *
 * Strategy:
 *
 *   For each spawn, ask the user systemd manager to create a
 *   transient scope under `cli-bridge-llm.slice`:
 *
 *     systemd-run --user --scope --collect --quiet
 *                 --unit=cli-bridge-<rand>.scope
 *                 --slice=cli-bridge-llm.slice
 *                 -- <bin> <args...>
 *
 *   The scope owns its own cgroup. On chat() finally we write `1`
 *   to the scope's `cgroup.kill` — a Linux 5.14+ kernel feature
 *   that SIGKILLs every task in the cgroup atomically, regardless
 *   of pgid manipulation. `--collect` removes the unit once empty.
 *
 *   killTree() still runs first to give the direct child a chance
 *   to flush stdout and exit cleanly; the cgroup-kill in release()
 *   is the belt-and-suspenders backstop that catches escapees.
 *
 * Fallback:
 *
 *   If systemd-run is unavailable (running outside a systemd user
 *   manager, in a minimal container, etc.) this spawner degrades
 *   to hostSpawner. Detection is a one-shot synchronous probe at
 *   module load — cheap and definitive.
 */

import { execFile } from 'node:child_process'
import { spawnCaptured as spawn } from './raw-capture.js'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { totalmem } from 'node:os'
import { posix } from 'node:path'
import { promisify } from 'node:util'
import { withLineageEnv } from '../trace/lineage.js'
import { executorSaturatedError, hostSpawner, sanitizeHostEnv, spawnPassthroughKeys } from './host.js'
import { applyJail, effectiveNativeStore } from './jail-support.js'
import { IdlePlaces, type IdleRunner } from './idle-places.js'
import { scopePopulated } from './owned-cgroup.js'
import { recordRunStop } from './run-stops.js'
import { killTree, retryCleanupUntilSuccessful } from './process-tree.js'
import type { ExecutorSlot, Spawner, SpawnResult } from './types.js'
import { assertScopedLimits, scopeLimitsFromEnv, type ScopedExecutorLimits } from '../config.js'

const SLICE = 'cli-bridge-llm.slice'
const DEFAULT_SCOPE_TASKS_MAX = 128
const GIB = 1024 ** 3

/**
 * Per-scope `MemoryMax` default, sized from host memory.
 *
 * `MemoryMax` bounds the whole scope: the harness CLI, the tools it runs, and
 * any test workers under them. The old fixed `3G` fit a 32 GB box but killed
 * legitimate work on the 128 GB GTR: on 2026-09-22 the kernel OOM-killed
 * python lanes under Kimi at `anon-rss` ≈ 3.0 GB (pids 953753 and 940526),
 * then 12 discovery-lab lanes, all in `cli-bridge-llm` scopes limited to
 * 3145728 kB, until each bridge got a per-host override.
 *
 * - One eighth of host memory: one runaway lane can hold at most 1/8 of RAM,
 *   so the default 4 concurrent scopes hold at most half the host and
 *   interactive sessions and sshd keep the rest.
 * - Rounded up to a whole GiB: `MemTotal` reads below installed RAM because
 *   firmware, the kernel, and integrated-GPU carve-outs reserve some of it
 *   (the 128 GB GTR reports 121 GiB). Rounding up keeps a 64 GB host at 8G
 *   when up to 8 GiB is reserved.
 * - Floor 3G: the previous fixed default, which every deployed bridge has run
 *   with, so this change does not tighten the cap on any host. It also covers
 *   a harness at rest (`claude --print` is 0.5 to 2 GB resident).
 * - Ceiling 8G: about 2.6 times the largest legitimate lane observed. A lane
 *   above that is almost always a leak or runaway test workers, and a larger
 *   cap only delays the kill while the lane presses on the host.
 *
 * Sized from `os.totalmem()`, not `os.constrainedMemory()`: scopes live under
 * `cli-bridge-llm.slice`, outside the bridge service's own cgroup, so the
 * service's `MemoryMax` does not bound them. An aggregate cap belongs on the
 * slice. `CLI_BRIDGE_SCOPE_MEMORY_MAX` overrides this default.
 */
export const SCOPE_MEMORY_FLOOR_GIB = 3
export const SCOPE_MEMORY_CEILING_GIB = 8
const SCOPE_MEMORY_HOST_DIVISOR = 8

export function defaultScopeMemoryMax(hostMemoryBytes: number): string {
  // Fail toward the proven floor if the host reports nothing usable.
  if (!Number.isFinite(hostMemoryBytes) || hostMemoryBytes <= 0) return `${SCOPE_MEMORY_FLOOR_GIB}G`
  const shareGib = Math.ceil(hostMemoryBytes / SCOPE_MEMORY_HOST_DIVISOR / GIB)
  return `${Math.min(SCOPE_MEMORY_CEILING_GIB, Math.max(SCOPE_MEMORY_FLOOR_GIB, shareGib))}G`
}

const DEFAULT_SCOPE_MEMORY_MAX = defaultScopeMemoryMax(totalmem())

/** The `MemoryMax` each scope receives: the operator override, else the host-sized default. */
export function resolveScopeMemoryMax(
  env: NodeJS.ProcessEnv = process.env,
  hostDefault: string = DEFAULT_SCOPE_MEMORY_MAX,
): string {
  return env.CLI_BRIDGE_SCOPE_MEMORY_MAX || hostDefault
}
const SYSTEMD_RUN_BIN = existsSync('/usr/bin/systemd-run') ? '/usr/bin/systemd-run' : '/bin/systemd-run'
const SYSTEMCTL_BIN = existsSync('/usr/bin/systemctl') ? '/usr/bin/systemctl' : '/bin/systemctl'
const execFileAsync = promisify(execFile)

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
}

export class ScopedSemaphore {
  private inFlight = 0
  private bulkInFlight = 0
  private readonly waiters: Record<'reserved' | 'bulk', Waiter[]> = { reserved: [], bulk: [] }
  /** The lane each offered place was taken in. */
  private readonly lanes = new WeakMap<object, 'reserved' | 'bulk'>()
  readonly idle = new IdlePlaces(() => {
    const queued = this.waiters.reserved.length + this.waiters.bulk.length
    return queued && queued + Math.max(0, this.inFlight - this.max)
  // While bulk work fills its share, a place of the reserved lane is of no use to a bulk waiter.
  }, (place) => this.waiters.reserved.length > 0 || this.lanes.get(place) === 'bulk' || this.bulkInFlight < this.max - this.reserved)
  acquires = 0
  timeouts = 0

  private max = 0
  private acquireDeadlineMs = 0
  private maxAcquireDeadlineMs = 0
  /**
   * Slots inside `max` that only `reserved` callers may occupy. Mirrors the
   * host admission lane: reserving at admission alone is not enough, because
   * this semaphore is the tighter of the two whenever
   * CLI_BRIDGE_SCOPE_MAX_CONCURRENCY < BRIDGE_HOST_CHAT_MAX_ACTIVE.
   */
  private reserved = 0

  constructor(limits: ScopedExecutorLimits) {
    this.configure(limits)
  }

  /**
   * Replace the limits in place. Held slots stay held; raised bounds admit
   * waiters at once, and lowered ones admit nothing new until enough release.
   * A waiter keeps the deadline it was queued with.
   */
  configure(limits: ScopedExecutorLimits): void {
    assertScopedLimits(limits)
    this.max = limits.maxConcurrency
    this.reserved = limits.reservedConcurrency
    this.acquireDeadlineMs = limits.acquireDeadlineMs
    this.maxAcquireDeadlineMs = limits.maxAcquireDeadlineMs
    this.admitWaiters()
  }

  private canAdmit(admissionClass: 'reserved' | 'bulk'): boolean {
    if (this.inFlight >= this.max) return false
    if (admissionClass === 'bulk') return this.bulkInFlight < this.max - this.reserved
    return true
  }

  private take(admissionClass: 'reserved' | 'bulk'): void {
    this.inFlight += 1
    if (admissionClass === 'bulk') this.bulkInFlight += 1
  }

  async acquire(admissionClass: 'reserved' | 'bulk' = 'bulk', requestedDeadlineMs?: number, signal?: AbortSignal): Promise<void> {
    this.acquires += 1
    signal?.throwIfAborted()
    const deadlineMs = this.resolveDeadline(requestedDeadlineMs)
    if (this.canAdmit(admissionClass)) {
      this.take(admissionClass)
      return
    }
    await new Promise<void>((resolve, reject) => {
      const queue = this.waiters[admissionClass]
      const onAbort = (): void => {
        const idx = queue.indexOf(waiter)
        if (idx < 0) return
        queue.splice(idx, 1)
        waiter.reject(signal?.reason instanceof Error ? signal.reason : new Error('scoped-host acquire aborted'))
      }
      const finish = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const timer = setTimeout(() => {
        const idx = queue.indexOf(waiter)
        if (idx >= 0) queue.splice(idx, 1)
        this.timeouts += 1
        waiter.reject(executorSaturatedError(
          'scoped-host',
          'scoped-host-executor',
          this.inFlight,
          this.max,
          queue.length,
          deadlineMs,
          `lane=${admissionClass}, bulk=${this.bulkInFlight}/${this.max - this.reserved}`,
        ))
      }, deadlineMs).unref()
      const waiter: Waiter = {
        resolve: () => { finish(); resolve() },
        reject: (error) => { finish(); reject(error) },
      }
      queue.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      else this.idle.reclaim()
    })
  }

  /** A place whose process only waits for its next work (`ExecutorSlot.offer`). */
  offer(place: object, admissionClass: 'reserved' | 'bulk', runner: IdleRunner): void {
    this.lanes.set(place, admissionClass)
    this.idle.offer(place, runner)
  }

  /** A request may shorten or lengthen the wait, never past the server cap. */
  resolveDeadline(requestedDeadlineMs?: number): number {
    if (requestedDeadlineMs === undefined) return this.acquireDeadlineMs
    return Math.max(1, Math.min(requestedDeadlineMs, this.maxAcquireDeadlineMs))
  }

  release(admissionClass: 'reserved' | 'bulk' = 'bulk'): void {
    if (this.inFlight > 0) this.inFlight -= 1
    if (admissionClass === 'bulk' && this.bulkInFlight > 0) this.bulkInFlight -= 1
    this.admitWaiters()
  }

  /** Reserved waiters first, FIFO within a lane. */
  private admitWaiters(): void {
    for (const lane of ['reserved', 'bulk'] as const) {
      const queue = this.waiters[lane]
      while (queue.length > 0 && this.canAdmit(lane)) {
        const next = queue.shift()
        if (!next) break
        this.take(lane)
        next.resolve()
      }
    }
  }

  snapshot(): {
    in_flight: number
    max: number
    queued: number
    acquire_deadline_ms: number
    max_acquire_deadline_ms: number
    acquires: number
    timeouts: number
    reserved: number
    bulk_in_flight: number
    bulk_max: number
    queued_reserved: number
    queued_bulk: number
  } {
    return {
      in_flight: this.inFlight,
      max: this.max,
      queued: this.waiters.reserved.length + this.waiters.bulk.length,
      acquire_deadline_ms: this.acquireDeadlineMs,
      max_acquire_deadline_ms: this.maxAcquireDeadlineMs,
      acquires: this.acquires,
      timeouts: this.timeouts,
      reserved: this.reserved,
      bulk_in_flight: this.bulkInFlight,
      bulk_max: this.max - this.reserved,
      queued_reserved: this.waiters.reserved.length,
      queued_bulk: this.waiters.bulk.length,
    }
  }
}

let processSemaphore: ScopedSemaphore | undefined

/** This process's one scoped semaphore, built from the environment on first use, as host.ts does. */
function scopedSemaphore(): ScopedSemaphore {
  return processSemaphore ??= new ScopedSemaphore(scopeLimitsFromEnv(process.env))
}

/**
 * Apply a server's scope limits to this process's one scoped semaphore. Like
 * the host semaphore it protects the box, so it is process-wide: the server
 * started last sets the limits every scoped spawn in this process sees.
 */
export function configureScopedHostExecutor(limits: ScopedExecutorLimits): void {
  if (processSemaphore) processSemaphore.configure(limits)
  else processSemaphore = new ScopedSemaphore(limits)
}

/** Result of the one-shot probe. `null` until first call, then cached. */
let systemdRunUsable: boolean | null = null

function systemdRunReachable(): boolean {
  try {
    // systemd-run is at a stable path on every distro we support.
    // We probe by spawning `systemd-run --user --scope --quiet -- /bin/true`
    // synchronously is awkward, so probe by file existence + a cheap
    // env check. The actual call site catches spawn errors and falls
    // back per-invocation; this just avoids the overhead of trying
    // when we know systemd-run can't work.
    if (!existsSync('/usr/bin/systemd-run') && !existsSync('/bin/systemd-run')) return false
    // User systemd manager must be reachable. XDG_RUNTIME_DIR
    // pointing at a directory with systemd/private is the canonical
    // signal that `--user` will work.
    const xdg = process.env.XDG_RUNTIME_DIR
    return !!xdg && existsSync(`${xdg}/systemd/private`)
  } catch {
    return false
  }
}

/** The first spawn decides, and every later spawn reuses that answer. */
function probeSystemdRun(): boolean {
  if (systemdRunUsable === null) systemdRunUsable = systemdRunReachable()
  return systemdRunUsable
}

/**
 * What the next spawn would decide, without deciding it. A diagnostic read
 * must not cache a transient answer (the user manager restarting while
 * /health is polled) that would pin every later spawn to the uncapped
 * hostSpawner fallback.
 */
function scopedExecutionAvailable(): boolean {
  return systemdRunUsable ?? systemdRunReachable()
}

/**
 * The env handed to the systemd-run wrapper.
 *
 * `undefined` is not an empty environment — it is Node's INHERIT, and the whole bridge environment
 * (PATH first among it) is what lets systemd-run resolve `pi`, `claude`, `codex`, `opencode` at all.
 * Spreading an undefined base into an object silently converted "inherit everything" into "these two
 * transport variables and nothing else": every unjailed host spawn lost its PATH at once, and the
 * bridge reported `Failed to find executable pi: No such file or directory` for every backend
 * simultaneously — a total outage that reads like four missing CLIs.
 *
 * So an absent base stays absent. The bus transport variables are read from `process.env` and are
 * therefore already present in an inherited environment; they only need re-injecting when a caller
 * supplied an explicit, narrowed env that stripped them (the case #126 fixed).
 */
export function resolveScopedSpawnEnv(
  hostEnv: NodeJS.ProcessEnv | undefined,
  busTransportEnv: Record<string, string>,
): NodeJS.ProcessEnv | undefined {
  if (hostEnv === undefined) return undefined
  return { ...hostEnv, ...busTransportEnv }
}

/** Resolve a process's cgroup-v2 path from `/proc/<pid>/cgroup`. */
function resolveProcessControlGroup(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    const line = raw.split('\n').find((l) => l.startsWith('0::'))
    if (!line) return null
    const controlGroup = line.slice(3)
    return controlGroup.startsWith('/') ? controlGroup : null
  } catch {
    return null
  }
}

function isCanonicalControlGroup(value: string): boolean {
  return value.startsWith('/') && value !== '/' && posix.normalize(value) === value && !/[\0\r\n]/.test(value)
}

function isOwnedScopeUnitName(unitName: string): boolean {
  return /^cli-bridge-[1-9]\d*-[0-9a-f]{12}\.scope$/.test(unitName)
}

function isSameOrAncestor(candidate: string, path: string): boolean {
  const rel = posix.relative(candidate, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel))
}

/**
 * Prove a systemd-reported cgroup belongs to the exact random scope this
 * process created. A PID-derived path is insufficient: when systemd-run fails,
 * its wrapper remains in the caller's service/tmux cgroup.
 */
export function isOwnedScopeControlGroup(
  controlGroup: string,
  unitName: string,
  currentControlGroup: string | null,
): boolean {
  if (!isOwnedScopeUnitName(unitName)) return false
  if (!isCanonicalControlGroup(controlGroup)) return false
  if (!currentControlGroup || !isCanonicalControlGroup(currentControlGroup)) return false

  const parts = controlGroup.split('/').filter(Boolean)
  if (parts.at(-1) !== unitName || parts.at(-2) !== SLICE) return false

  const normalizedCurrent = posix.normalize(currentControlGroup)
  if (normalizedCurrent !== currentControlGroup || /[\0\r\n]/.test(normalizedCurrent)) return false
  // Never target the bridge's own cgroup or any of its ancestors. Killing a
  // descendant is safe; killing an ancestor terminates the bridge and its
  // interactive caller along with the intended child.
  return !isSameOrAncestor(controlGroup, normalizedCurrent)
}

async function resolveUnitControlGroup(unitName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      SYSTEMCTL_BIN,
      ['--user', 'show', '--property=ControlGroup', '--value', unitName],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 4096 },
    )
    const lines = stdout.trim().split('\n')
    if (lines.length !== 1 || !lines[0]) return null
    return lines[0]
  } catch {
    return null
  }
}

/** Resolves true when systemd has no such unit any more: `--collect` removes a scope only once it is empty. */
async function stopScopeUnit(unitName: string): Promise<boolean> {
  if (!isOwnedScopeUnitName(unitName)) throw new Error('refusing to stop an unowned scope unit')
  try {
    await execFileAsync(
      SYSTEMCTL_BIN,
      ['--user', '--quiet', 'stop', unitName],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 4096 },
    )
    return false
  } catch (error) {
    // A collected scope is stopped. A missing user manager is not proof.
    const { stdout } = await execFileAsync(
      SYSTEMCTL_BIN,
      ['--user', 'show', '--property=LoadState', '--value', unitName],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 4096 },
    )
    if (stdout.trim() !== 'not-found') throw error
    return true
  }
}

/**
 * Kill every task in one owned scope and return only once the scope is empty.
 * A bridge restart calls this with a unit an earlier bridge process recorded.
 *
 * Resolves true when the empty scope was seen, and false when systemd stopped the unit but its cgroup could not be read.
 */
export async function killCgroup(unitName: string): Promise<boolean> {
  const controlGroup = await resolveUnitControlGroup(unitName)
  const currentControlGroup = resolveProcessControlGroup(process.pid)
  let cgPath: string | undefined
  if (controlGroup && isOwnedScopeControlGroup(controlGroup, unitName, currentControlGroup)) {
    cgPath = `/sys/fs/cgroup${controlGroup}`
    let killed = false
    try {
      if (!statSync(cgPath).isDirectory()) throw new Error('scope cgroup is not a directory')
      // cgroup.kill (Linux 5.14+) SIGKILLs every task in the cgroup
      // atomically. Faster than walking cgroup.procs and ignores
      // pgid manipulation by descendants.
      await writeFile(`${cgPath}/cgroup.kill`, '1')
      killed = true
    } catch {
      // fall through to systemctl
    }
    if (killed) {
      for (let waited = 0; waited < 5_000; waited += 20) {
        if (!scopePopulated(cgPath)) return true
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`scope ${unitName} still has tasks 5 s after cgroup.kill`)
    }
  }
  // Safe fallback: stop only the exact random unit. Never infer a kill target
  // from the launcher's PID when ownership could not be proven.
  const collected = await stopScopeUnit(unitName)
  return collected || (cgPath !== undefined && !scopePopulated(cgPath))
}

/**
 * Kill and drain a scope an earlier bridge process recorded. True only when the
 * scope still held tasks, which proves its runner outlived that bridge.
 */
export async function drainOrphanScope(unitName: string): Promise<boolean> {
  const controlGroup = await resolveUnitControlGroup(unitName)
  if (!controlGroup || !isOwnedScopeControlGroup(controlGroup, unitName, resolveProcessControlGroup(process.pid))) return false
  if (!scopePopulated(`/sys/fs/cgroup${controlGroup}`)) return false
  await killCgroup(unitName)
  return true
}

/** The request cannot finish until its owned scope stop has settled. */
export async function terminateScopedWorkload(
  child: SpawnResult['child'],
  unitName: string,
  stopScope: (unit: string) => Promise<unknown> = killCgroup,
): Promise<void> {
  await killTree(child)
  await stopScope(unitName)
}

export const scopedHostSpawner: Spawner = async (bin, args, opts) => {
  if (!probeSystemdRun()) {
    return hostSpawner(bin, args, opts)
  }

  const admissionClass = opts.admissionClass ?? 'bulk'
  // A health probe takes no workload slot; see `SpawnOpts.probe`.
  if (!opts.probe) await scopedSemaphore().acquire(admissionClass, opts.acquireDeadlineMs, opts.signal)
  // The place is given back once the process is gone, and while it is parked (`ExecutorSlot`), as on the host executor.
  let held = opts.probe !== true
  const place = {}
  let ended = false
  let resuming: Promise<boolean> | null = null
  const giveBack = (): void => {
    if (!held) return
    held = false
    scopedSemaphore().idle.gone(place)
    scopedSemaphore().release(admissionClass)
  }
  const releaseSemaphore = (): void => {
    ended = true
    giveBack()
  }
  const slot: ExecutorSlot | undefined = opts.probe ? undefined : {
    park: () => { if (!resuming) giveBack() },
    offer: (runner) => { if (held) scopedSemaphore().offer(place, admissionClass, runner) },
    resume: (deadlineMs, signal) => {
      scopedSemaphore().idle.withdraw(place)
      if (ended) return Promise.reject(new Error('the scoped process has exited and holds no executor slot'))
      if (held) return Promise.resolve(false)
      // One wait per parked place: a second caller joins it instead of taking a second place.
      return resuming ??= scopedSemaphore().acquire(admissionClass, deadlineMs, signal).then(() => {
        resuming = null
        if (ended) {
          scopedSemaphore().release(admissionClass)
          throw new Error('the scoped process exited while its turn waited for an executor slot')
        }
        held = true
        return true
      }, (error: unknown) => {
        resuming = null
        throw error
      })
    },
  }

  // Unit name MUST be unique per spawn; collisions would refuse to
  // start. Include pid + 12 random hex chars (96 bits of entropy).
  const unitName = `cli-bridge-${process.pid}-${randomBytes(6).toString('hex')}.scope`
  const tasksMax = positiveIntEnv('CLI_BRIDGE_SCOPE_TASKS_MAX', DEFAULT_SCOPE_TASKS_MAX)
  const runtimeMaxSec = optionalPositiveIntEnv('CLI_BRIDGE_SCOPE_RUNTIME_MAX_SEC')
  const memoryMax = resolveScopeMemoryMax()

  // Wrap (bin, args) in the OS write-jail FIRST (when a spec is present),
  // then put the wrapped command inside the systemd scope: the cgroup
  // contains the launcher → CLI tree, so cgroup.kill still reaps it.
  // Pass-through (jailed.bin/args === bin/args) when no jail spec.
  let jailCleanup: (() => Promise<void> | void) | undefined
  let jailed
  try {
    opts.signal?.throwIfAborted()
    jailed = await applyJail(bin, args, opts)
    jailCleanup = jailed.cleanup
    opts.signal?.throwIfAborted()
  } catch (err) {
    releaseSemaphore()
    if (jailCleanup) await jailCleanup()
    throw err
  }

  const wrapped: string[] = [
    '--user',
    '--scope',
    '--collect',           // auto-remove the scope unit once empty
    '--quiet',
    `--unit=${unitName}`,
    `--slice=${SLICE}`,
    `--property=TasksMax=${tasksMax}`,
    `--property=MemoryMax=${memoryMax}`,
    ...(runtimeMaxSec === null ? [] : [`--property=RuntimeMaxSec=${runtimeMaxSec}`]),
    // `stop` ends the agent because one of its children ran out of memory. The kernel already kills only
    // the largest process, and release() empties the scope, so nothing is left behind.
    '--property=OOMPolicy=continue',
    '--',
    jailed.bin,
    ...jailed.args,
  ]

  // systemd-run itself resolves the user manager through XDG_RUNTIME_DIR /
  // DBUS_SESSION_BUS_ADDRESS in ITS environment. A backend with a strict child
  // env allowlist (prime) strips both, so without re-injecting the bridge's own
  // transport vars the wrapper exits 1 ("Failed to connect to bus") and the
  // failure is misattributed to the backend CLI. Transport plumbing, not
  // credentials — the payload ignores them.
  const busTransportEnv: Record<string, string> = {}
  for (const key of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const) {
    const value = process.env[key]
    if (value) busTransportEnv[key] = value
  }

  let child
  let nativeStore: SpawnResult['effectiveNativeStore']
  try {
    const env = resolveScopedSpawnEnv(
      withLineageEnv(sanitizeHostEnv(jailed.env, opts.cwd, spawnPassthroughKeys(opts, jailed)), opts.lineageEnv),
      busTransportEnv,
    )
    nativeStore = effectiveNativeStore(opts, jailed, env)
    child = spawn(SYSTEMD_RUN_BIN, wrapped, {
      signal: opts.signal,
      stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
      cwd: opts.cwd,
      env,
      // `detached: true` makes the wrapper a process-group leader, so
      // existing killTree() (kill -pgid) still works as the graceful
      // first signal. The cgroup-kill in release() is the hard backstop.
      detached: true,
    })
  } catch (err) {
    releaseSemaphore()
    if (jailCleanup) void Promise.resolve(jailCleanup()).catch(() => {})
    throw err
  }

  let spawnError: Error | null = null
  child.on('error', (err) => { spawnError = err })
  let released = false
  let scopeStop: Promise<boolean> | null = null
  let stoppedAfterExit = false
  const started = child
  const stopScope = (): Promise<boolean> => {
    const exited = started.exitCode !== null || started.signalCode !== null
    // An abort reaches this before systemd-run has ended, and it may still create the scope: look once more then.
    if (scopeStop && !stoppedAfterExit && exited) scopeStop = null
    if (!scopeStop) {
      stoppedAfterExit = exited
      const stopping: Promise<boolean> = killCgroup(unitName).catch((error) => {
        if (scopeStop === stopping) scopeStop = null
        throw error
      })
      scopeStop = stopping
    }
    return scopeStop
  }
  recordRunStop(started, { probe: opts.probe, hostSocketsClosed: jailed.hostSocketsClosed }, async () => {
    await terminateScopedWorkload(started, unitName, stopScope)
    return await stopScope() && stoppedAfterExit ? 'emptied' : 'stopped'
  })
  const cleanup = async (): Promise<void> => {
    await stopScope()
    releaseSemaphore()
    if (jailCleanup) await jailCleanup()
  }
  const release = (): void => {
    if (released) return
    released = true
    void cleanup().catch(() => retryCleanupUntilSuccessful(cleanup))
  }
  child.once('exit', release)
  child.once('error', release)

  const result: SpawnResult = {
    child,
    effectiveNativeStore: nativeStore,
    terminate: () => terminateScopedWorkload(child, unitName, stopScope),
    release,
    spawnError: () => spawnError,
    scope: unitName,
    ...(slot ? { slot } : {}),
    ...(jailed.exitStatusCarriesSignal ? { exitStatusCarriesSignal: true } : {}),
  }
  return result
}
scopedHostSpawner.executionEnvironment = 'host'

/**
 * Diagnostics for /metrics and /health. `memory_max` is the value the next
 * scope receives, so an operator can confirm the host-sized default or the
 * override without starting a run. It is `null` when systemd-run is unusable:
 * spawns then fall back to hostSpawner and no cap bounds them.
 */
export function scopedHostExecutorSnapshot(): {
  in_flight: number
  max: number
  queued: number
  acquire_deadline_ms: number
  max_acquire_deadline_ms: number
  acquires: number
  timeouts: number
  reserved: number
  bulk_in_flight: number
  bulk_max: number
  queued_reserved: number
  queued_bulk: number
  memory_max: string | null
} {
  return {
    ...scopedSemaphore().snapshot(),
    memory_max: scopedExecutionAvailable() ? resolveScopeMemoryMax() : null,
  }
}

function positiveIntEnv(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function optionalPositiveIntEnv(name: string): number | null {
  const raw = process.env[name]
  if (raw === undefined || raw === '' || raw === '0') return null
  if (!/^\d+$/.test(raw)) {
    throw new Error(`invalid ${name}: expected a positive integer or 0 to disable`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`invalid ${name}: expected a positive integer or 0 to disable`)
  }
  return value
}
