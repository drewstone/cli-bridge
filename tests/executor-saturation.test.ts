/**
 * Executor saturation — a full box answers "capacity", not "failure".
 *
 * Measured 2026-08-22 on one bridge running two graph runs: 2 of 6 worker
 * spawns died on `host-executor: acquire timeout after 60000ms (in_flight=4/4)`
 * and the slots freed seconds later. The refusal reached the caller as a plain
 * error with no status, no capacity flag, and no proof that provider dispatch
 * had never started, so a retry loop had to sniff the message text.
 *
 * Coverage:
 *   1. The refusal is typed, carries the counts, and keeps the prose signature
 *      existing retry loops key on.
 *   2. The chat route answers 429 + `Retry-After` with the counts in the body.
 *   3. The body fits the 300-byte window a client reads it through, so its
 *      `provider_dispatch` survives the slice.
 *   4. A per-request acquire deadline is honoured and capped by the server max.
 *   5. `/health` reports the same counts a launcher gates admission on.
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { Hono } from 'hono'
import { BackendRegistry } from '../src/backends/registry.js'
import { SessionStore } from '../src/sessions/store.js'
import { RunRegistry } from '../src/runs/registry.js'
import { mountChatCompletions } from '../src/routes/chat-completions.js'
import { mountHealth } from '../src/routes/health.js'
import { ExecutorSaturatedError } from '../src/executors/types.js'
import type { Backend, ChatDelta, ChatRequest } from '../src/backends/types.js'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { text } from 'node:stream/consumers'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A killed process that nobody has collected yet still has a pid, but it runs no more. */
function running(pid: number): boolean {
  try { process.kill(pid, 0) } catch { return false }
  try { return !/\) Z /u.test(readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return process.platform !== 'linux' }
}

/** A backend whose only behaviour is the refusal the host semaphore raises. */
class SaturatedBackend implements Backend {
  readonly name = 'saturated'
  lastRequest: ChatRequest | null = null
  matches(model: string): boolean {
    return model === 'saturated' || model.startsWith('saturated/')
  }
  async health() { return { name: this.name, state: 'ready' as const } }
  async *chat(req: ChatRequest): AsyncIterable<ChatDelta> {
    this.lastRequest = req
    throw new ExecutorSaturatedError(
      'host',
      { in_flight: 4, max: 4, queued: 1, deadline_ms: req.acquireDeadlineMs ?? 60_000 },
      `host-executor: acquire timeout after ${req.acquireDeadlineMs ?? 60_000}ms (in_flight=4/4, queued=1)`,
    )
    yield { finish_reason: 'stop' }
  }
}

describe('host executor — typed saturation refusal', () => {
  beforeEach(() => {
    vi.resetModules()
    process.env.BRIDGE_HOST_MAX_CONCURRENCY = '1'
    process.env.BRIDGE_HOST_ACQUIRE_DEADLINE_MS = '50'
    process.env.BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS = '400'
  })
  afterEach(() => {
    delete process.env.BRIDGE_HOST_MAX_CONCURRENCY
    delete process.env.BRIDGE_HOST_ACQUIRE_DEADLINE_MS
    delete process.env.BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS
  })

  it.skipIf(process.platform !== 'linux')('retains output and exit status when short commands finish during concurrent launches', async () => {
    const codes = [0, 17, 0, 23, 0, 31]
    process.env.BRIDGE_HOST_MAX_CONCURRENCY = String(codes.length)
    const { hostSpawner } = await import('../src/executors/host.js')
    const { waitForProcessClose } = await import('../src/backends/process-lines.js')
    const turns = await Promise.all(codes.map(async (code, index) => {
      const spawned = await hostSpawner('/bin/sh', ['-c', 'printf "%s" "$0"; exit "$1"', String(index), String(code)], {})
      const { child } = spawned
      try {
        return await Promise.all([text(child.stdout!), text(child.stderr!), waitForProcessClose(child)])
      } finally { spawned.release() }
    }))
    expect(turns).toEqual(codes.map((code, index) => [String(index), '', { code, signal: null }]))
  })

  it('rejects a starved acquire with the counts and the retry-safe facts', async () => {
    const { hostSpawner } = await import('../src/executors/host.js')
    const { ExecutorSaturatedError: Saturated } = await import('../src/executors/types.js')
    const holder = await hostSpawner('node', ['-e', 'setTimeout(()=>{},5000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const refused = await hostSpawner('node', ['-e', '0'], { stdio: ['ignore', 'pipe', 'pipe'] })
        .then(() => null, (error: unknown) => error)
      expect(refused).toBeInstanceOf(Saturated)
      const error = refused as ExecutorSaturatedError
      expect(error.code).toBe('executor_saturated')
      expect(error.providerDispatch).toBe('not_started')
      expect(error.capacity).toBe(true)
      expect(error.httpStatus).toBe(429)
      expect(error.executor).toBe('host')
      expect(error.snapshot).toEqual({ in_flight: 1, max: 1, queued: 0, deadline_ms: 50 })
      // Retry loops already in production key on this prose. It stays.
      expect(error.message).toMatch(/host-executor: acquire timeout after 50ms \(in_flight=1\/1, queued=0\)/)
    } finally {
      holder.child.kill()
      holder.release()
    }
  })

  it('honours a longer per-request deadline and caps it at the server maximum', async () => {
    const { hostSpawner, resolveHostAcquireDeadlineMs } = await import('../src/executors/host.js')
    const { ExecutorSaturatedError: Saturated } = await import('../src/executors/types.js')
    expect(resolveHostAcquireDeadlineMs(undefined)).toBe(50)
    expect(resolveHostAcquireDeadlineMs(200)).toBe(200)
    // 10 minutes requested, 400 ms allowed by BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS.
    expect(resolveHostAcquireDeadlineMs(600_000)).toBe(400)

    const holder = await hostSpawner('node', ['-e', 'setTimeout(()=>{},5000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const started = Date.now()
      const refused = await hostSpawner('node', ['-e', '0'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        acquireDeadlineMs: 250,
      }).then(() => null, (error: unknown) => error as ExecutorSaturatedError)
      const waited = Date.now() - started
      expect(refused).toBeInstanceOf(Saturated)
      expect((refused as ExecutorSaturatedError).snapshot.deadline_ms).toBe(250)
      // The env default is 50 ms; the request bought itself the longer wait.
      expect(waited).toBeGreaterThanOrEqual(200)
    } finally {
      holder.child.kill()
      holder.release()
    }
  })

  it('caps a request deadline that exceeds the server maximum', async () => {
    const { hostSpawner } = await import('../src/executors/host.js')
    const holder = await hostSpawner('node', ['-e', 'setTimeout(()=>{},5000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const refused = await hostSpawner('node', ['-e', '0'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        acquireDeadlineMs: 900_000,
      }).then(() => null, (error: unknown) => error as ExecutorSaturatedError)
      expect((refused as ExecutorSaturatedError).snapshot.deadline_ms).toBe(400)
    } finally {
      holder.child.kill()
      holder.release()
    }
  })

  it('holds the slot after abort error until a SIGTERM-ignoring child stops', async () => {
    const { hostSpawner, hostExecutorSnapshot } = await import('../src/executors/host.js')
    const { terminateSpawned } = await import('../src/executors/process-tree.js')
    const controller = new AbortController()
    const holder = await hostSpawner('node', [
      '-e',
      "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)",
    ], { stdio: ['ignore', 'pipe', 'pipe'], signal: controller.signal })
    let next: Awaited<ReturnType<typeof hostSpawner>> | undefined
    try {
      await new Promise<void>((resolve) => holder.child.stdout?.once('data', () => resolve()))
      let admitted = false
      const waiting = hostSpawner('node', ['-e', 'setTimeout(()=>{},1000)'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        acquireDeadlineMs: 5_000,
      }).then((spawned) => {
        admitted = true
        return spawned
      })
      const abortError = new Promise<NodeJS.ErrnoException>((resolve) => {
        holder.child.once('error', (error) => resolve(error as NodeJS.ErrnoException))
      })
      controller.abort()
      expect((await abortError).code).toBe('ABORT_ERR')
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      expect(admitted).toBe(false)
      expect(hostExecutorSnapshot()).toMatchObject({ in_flight: 1, queued: 1 })
      holder.child.kill('SIGKILL')
      next = await waiting
      expect(admitted).toBe(true)
    } finally {
      holder.child.kill('SIGKILL')
      holder.release()
      if (next) {
        await terminateSpawned(next)
        next.release()
      }
    }
  })

  // Once as this host holds a command, and once below the parent a Linux host without a cgroup gives it. That parent
  // ends only after what the command left has ended, so the helper is asked when the next command gets the slot.
  it.skipIf(process.platform === 'win32').each(['as this host holds it', 'without a cgroup'])('gives the slot of an ended leader away only once its helper is gone, %s', async (how) => {
    // This checks process lifetime, not the 400ms admission cap tested above.
    process.env.BRIDGE_HOST_MAX_ACQUIRE_DEADLINE_MS = '20000'
    if (how === 'without a cgroup') {
      vi.doMock('../src/executors/owned-cgroup.js', () => ({
        createOwnedCgroup: () => { throw Object.assign(new Error('this host has no cgroup'), { code: 'ENOENT' }) },
      }))
    }
    const { hostSpawner, hostExecutorSnapshot } = await import('../src/executors/host.js')
    const { terminateSpawned } = await import('../src/executors/process-tree.js')
    const helperCode = "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"
    const leaderCode = `const {spawn}=require('node:child_process');const helper=spawn(process.execPath,['-e',${JSON.stringify(helperCode)}],{stdio:['ignore','pipe','ignore']});helper.stdout.once('data',()=>process.stdout.write(String(helper.pid)));process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`
    const holder = await hostSpawner('node', ['-e', leaderCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let next: Awaited<ReturnType<typeof hostSpawner>> | undefined
    let helper = 0
    let t0 = 0
    try {
      helper = Number(await new Promise<string>((resolve) => holder.child.stdout?.once('data', (data) => resolve(String(data)))))
      expect(running(helper)).toBe(true)
      let helperAtAdmission: boolean | undefined
      const waiting = hostSpawner('node', ['-e', 'setTimeout(()=>{},1000)'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        acquireDeadlineMs: 20_000,
      }).then((spawned) => {
        helperAtAdmission = running(helper)
        const raw = (() => { try { return readFileSync(`/proc/${helper}/stat`, 'utf8').slice(0, 60) } catch (e) { return String(e) } })()
        let alive = 'yes'; try { process.kill(helper, 0) } catch (e) { alive = String(e) }
        console.log('SEEN', how, 'helper', helper, 'running', helperAtAdmission, 'kill0', alive, 'stat', raw, 'ms', Date.now() - t0, readFileSync('/proc/self/cgroup', 'utf8').trim())
        return spawned
      })
      expect(hostExecutorSnapshot()).toMatchObject({ in_flight: 1, queued: 1 })
      // Abort also reaps descendants on Linux. Exercise the independent leader-exit path.
      t0 = Date.now()
      expect(holder.child.kill('SIGTERM')).toBe(true)
      next = await waiting
      expect(helperAtAdmission).toBe(false)
    } finally {
      vi.doUnmock('../src/executors/owned-cgroup.js')
      if (helper && running(helper)) process.kill(helper, 'SIGKILL')
      holder.release()
      if (next) {
        await terminateSpawned(next)
        next.release()
      }
    }
  }, 30_000)
})

describe('saturation refusal — the prose signature deployed clients key on', () => {
  // discovery-lab `tools/worker-spawn-retry.mjs` keys its retry loop on this
  // exact shape, and copies of it are already running. Nothing may come between
  // the executor name and the phrase, in any lane.
  const SIGNATURE = /(?:host-executor|scoped-host-executor|container-pool): acquire timeout after \d+ms/

  it('holds for every executor lane', () => {
    for (const [executor, message] of [
      ['host', 'host-executor: acquire timeout after 60000ms (in_flight=4/4, queued=1)'],
      ['scoped-host', 'scoped-host-executor: acquire timeout after 60000ms (lane=bulk, bulk=2/2, in_flight=4/4, queued=1)'],
      ['container-pool', 'container-pool: acquire timeout after 60000ms (in_flight=4/4, queued=1)'],
    ] as const) {
      const error = new ExecutorSaturatedError(
        executor,
        { in_flight: 4, max: 4, queued: 1, deadline_ms: 60_000 },
        message,
      )
      expect(error.message).toMatch(SIGNATURE)
    }
  })

  it('is the shape the host semaphore actually produces', async () => {
    vi.resetModules()
    process.env.BRIDGE_HOST_MAX_CONCURRENCY = '1'
    process.env.BRIDGE_HOST_ACQUIRE_DEADLINE_MS = '30'
    const { hostSpawner } = await import('../src/executors/host.js')
    const holder = await hostSpawner('node', ['-e', 'setTimeout(()=>{},5000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const refused = await hostSpawner('node', ['-e', '0'], { stdio: ['ignore', 'pipe', 'pipe'] })
        .then(() => null, (error: unknown) => error as Error)
      expect(refused?.message).toMatch(SIGNATURE)
    } finally {
      holder.child.kill()
      holder.release()
      delete process.env.BRIDGE_HOST_MAX_CONCURRENCY
      delete process.env.BRIDGE_HOST_ACQUIRE_DEADLINE_MS
    }
  })
})

describe('chat completions — saturation answers 429', () => {
  let dir: string
  let sessions: SessionStore
  let app: Hono
  let backend: SaturatedBackend

  const post = async (body: Record<string, unknown>): Promise<Response> => await app.request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'saturated',
      messages: [{ role: 'user', content: 'work' }],
      ...body,
    }),
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-bridge-saturation-'))
    sessions = new SessionStore(dir)
    backend = new SaturatedBackend()
    app = new Hono()
    mountChatCompletions(app, {
      registry: new BackendRegistry().register(backend),
      sessions,
      runs: new RunRegistry(),
    })
  })
  afterEach(() => {
    sessions.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers 429 with Retry-After and the executor counts', async () => {
    const response = await post({})
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('5')
    expect(await response.json()).toEqual({
      error: {
        type: 'executor_saturated',
        capacity: true,
        provider_dispatch: 'not_started',
        status: 429,
        executor: 'host',
        in_flight: 4,
        max: 4,
        queued: 1,
        deadline_ms: 60_000,
        retry_after_ms: 5_000,
        message: 'host-executor: acquire timeout after 60000ms (in_flight=4/4, queued=1)',
      },
    })
  })

  it('keeps the body inside the 300-byte window a client parses it through', async () => {
    // agent-runtime slices a bridge error body to 300 characters before it
    // JSON.parses it for `provider_dispatch`. A longer body is unparsable, and
    // the one-sided "nothing ran" fact is lost exactly when it matters.
    const response = await post({})
    const body = await response.text()
    expect(body.length).toBeLessThanOrEqual(300)
    expect(JSON.parse(body.slice(0, 300)).error.provider_dispatch).toBe('not_started')
  })

  it('carries the same facts on the streamed error frame', async () => {
    // A streaming request has already committed to 200 + SSE when the spawn
    // seam refuses, so the frame itself has to carry the status and the
    // capacity flag or the client falls back to sniffing prose.
    const response = await post({ stream: true })
    expect(response.status).toBe(200)
    const text = await response.text()
    const frame = text
      .split('\n')
      .filter((line) => line.startsWith('data: ') && line.includes('"error"'))
      .map((line) => JSON.parse(line.slice('data: '.length)))[0]
    expect(frame.error).toMatchObject({
      type: 'executor_saturated',
      status: 429,
      capacity: true,
      provider_dispatch: 'not_started',
      executor: { name: 'host', in_flight: 4, max: 4, queued: 1, deadline_ms: 60_000 },
    })
  })

  it('passes a capped per-request acquire deadline to the executor seam', async () => {
    const response = await post({ execution: { kind: 'host', acquireTimeoutMs: 5_000 } })
    expect(response.status).toBe(429)
    expect(backend.lastRequest?.acquireDeadlineMs).toBe(5_000)
  })

  it('refuses a malformed acquire deadline instead of silently defaulting', async () => {
    const response = await post({ execution: { kind: 'host', acquireTimeoutMs: 0 } })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { type: 'invalid_request_error' } })
  })
})

describe('health — executor occupancy', () => {
  it('reports the counts a launcher gates admission on', async () => {
    const app = new Hono()
    mountHealth(app, { registry: new BackendRegistry().register(new SaturatedBackend()) })
    const body = await (await app.request('/health')).json() as {
      executor: { in_flight: number; max: number; queued: number; scoped_host: { max: number } }
    }
    expect(body.executor).toMatchObject({
      in_flight: expect.any(Number),
      max: expect.any(Number),
      queued: expect.any(Number),
    })
    expect(body.executor.scoped_host.max).toEqual(expect.any(Number))
  })
})
