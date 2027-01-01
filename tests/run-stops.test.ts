/**
 * A run names its ending only after its processes were proven gone, and it never waits for ever for that proof.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { ChatDelta } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'
import { createOwnedCgroup } from '../src/executors/owned-cgroup.js'
import { spawnCaptured, withRawProcessCapture, type TerminalNativeCapture } from '../src/executors/raw-capture.js'
import { currentRunStops, recordRunStop, RunStops, type ProvenStop } from '../src/executors/run-stops.js'
import { LinuxBwrapJail } from '../src/jail/index.js'
import { mountRuns } from '../src/routes/runs.js'
import { RunRegistry } from '../src/runs/registry.js'

type Stop = () => Promise<ProvenStop>
const failed: Stop = async () => { throw new Error('the scope still has tasks') }
const stopped: Stop = async () => 'stopped'
const emptied: Stop = async () => 'emptied'

const registries: RunRegistry[] = []
afterEach(() => { for (const registry of registries.splice(0)) registry.clear() })
function claim(options?: ConstructorParameters<typeof RunRegistry>[0]) {
  const runs = new RunRegistry(options)
  registries.push(runs)
  return { runs, run: runs.claim('run', 'digest').run }
}
const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve()
  else signal.addEventListener('abort', () => resolve(), { once: true })
})

/** A turn whose one process is stopped by `stop`, and which ends the way `end` does. */
async function* turn(stop: Stop, end: () => Promise<void> = async () => {}): AsyncIterable<ChatDelta> {
  currentRunStops()!.add(stop)
  yield { content: 'the answer' }
  await end()
  yield { finish_reason: 'stop' }
}

describe('the ending of a run', () => {
  it.each([
    ['done', stopped, 'done'], ['done', failed, 'unknown'],
    ['error', stopped, 'error'], ['error', failed, 'unknown'],
    ['cancelled', stopped, 'cancelled'], ['cancelled', failed, 'unknown'],
  ] as const)('a turn that ended as %s', async (ending, stop, expected) => {
    const { runs, run } = claim()
    const job = run.pump(turn(stop, async () => {
      if (ending === 'error') throw new Error('the harness failed')
      if (ending === 'cancelled') await aborted(run.signal)
    }))
    await run.whenStarted()
    if (ending === 'cancelled') expect(runs.cancel('run')).toBe(true)
    await job
    expect(await run.whenTerminal()).toMatchObject({ status: expected, terminal: true })
  })

  it.each([[stopped, 'error'], [failed, 'unknown']] as const)('a turn that outlived its limit', async (stop, expected) => {
    const { run } = claim({ maxLifetimeMs: 20 })
    void run.pump(turn(stop, () => new Promise(() => {})))
    expect((await run.whenTerminal()).status).toBe(expected)
  })

  it('counts a stop that worked on the second try', async () => {
    const { run } = claim()
    let tries = 0
    // The capture asks first, and the ending asks again.
    const stop: Stop = async () => { if (++tries === 1) throw new Error('not yet'); return 'emptied' }
    let seen: Parameters<TerminalNativeCapture>[0] | undefined
    await run.pump(withRawProcessCapture(turn(stop), run.snapshot(), 'any-harness', undefined, { values: [] }, async (input) => { seen = input }, null))
    expect(run.snapshot().status).toBe('done')
    expect(tries).toBe(2)
    expect(seen).not.toHaveProperty('treeGone')
  })

  it('answers a caller that waits for its cancel when the stop is not confirmed', async () => {
    const { runs, run } = claim()
    const app = new Hono()
    mountRuns(app, { runs })
    void run.pump(turn(failed, () => aborted(run.signal)))
    await run.whenStarted()
    const response = await app.request('/v1/runs/run/cancel?wait_ms=5000', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ cancelled: false, terminal: true, run: { status: 'unknown' } })
  })
})

describe('what the capture says about the process tree', () => {
  async function capture(stops: ReadonlyArray<Stop | undefined>, script = '') {
    const { run } = claim()
    const children: Array<ReturnType<typeof spawnCaptured>> = []
    let seen: Parameters<TerminalNativeCapture>[0] | undefined
    async function* source(): AsyncIterable<ChatDelta> {
      for (const stop of stops) {
        children.push(spawnCaptured(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }))
        if (stop) currentRunStops()!.add(stop)
      }
      yield { content: 'the answer' }
      yield { finish_reason: 'stop' }
    }
    try {
      await run.pump(withRawProcessCapture(source(), run.snapshot(), 'any-harness', undefined, { values: [] }, async (input) => { seen = input }, null))
    } finally { for (const child of children) child.kill('SIGKILL') }
    const answer: ChatDelta[] = []
    for await (const { delta } of run.attach()) answer.push(delta)
    return { seen: seen!, status: run.snapshot().status, answer, failure: run.failure() }
  }

  it('says that nothing is left when every process had a cgroup that was emptied', async () => {
    const { seen, status } = await capture([emptied, emptied])
    expect(status).toBe('done')
    expect(seen.processes).toHaveLength(2)
    expect(seen.treeGone).toBe(true)
  })

  it.each([
    ['the clean-up failed', [failed], 'unknown'],
    ['there was no cgroup at all', [stopped], 'done'],
    ['nobody said how the stop ended', [undefined], 'done'],
    ['only one of two was emptied', [emptied, stopped], 'done'],
  ] as const)('leaves it out when %s', async (_case, stops, expected) => {
    const { seen, status } = await capture(stops)
    expect(status).toBe(expected)
    expect(seen.processes).toHaveLength(stops.length)
    expect(seen).not.toHaveProperty('treeGone')
  })

  it('still ends when a process can not be stopped and never closes its output', async () => {
    const { seen, status, answer, failure } = await capture([failed], 'setTimeout(()=>{},60000)')
    expect(status).toBe('unknown')
    // The turn had finished, and its answer stays a finished answer.
    expect(answer.at(-1)).toMatchObject({ finish_reason: 'stop' })
    expect(failure).toBeUndefined()
    expect(seen.processIds).toHaveLength(1)
    expect(seen.processes).toHaveLength(0)
    expect(seen).not.toHaveProperty('treeGone')
  })
})

it.each([[true, 'emptied'], [undefined, 'stopped']] as const)('counts an empty cgroup only with the jail for it (%s)', async (hostSocketsClosed, expected) => {
  const stops = new RunStops()
  const child = { pid: undefined, exitCode: null, signalCode: null } as never
  for await (const _ of stops.own((async function* () {
    recordRunStop(child, { hostSocketsClosed }, emptied)
    yield 'started'
  })())) { /* read it */ }
  expect(await stops.settle()).toBe(expected)
})

function hasCgroup(): boolean {
  try { createOwnedCgroup().remove(); return true } catch { return false }
}

it.skipIf(!hasCgroup())('removes an empty cgroup with the empty ones below it', () => {
  const owned = createOwnedCgroup()
  mkdirSync(`${owned.directory}/child/grandchild`, { recursive: true })
  owned.remove()
  expect(existsSync(owned.directory)).toBe(false)
})

describe.skipIf(!new LinuxBwrapJail().isAvailable())('a real run in a Bubblewrap jail', () => {
  it.each([['write-jail', false], ['fs-jail', true]] as const)('%s', async (_mode, readConfine) => {
    const projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'run-stops-')))
    try {
      const { run } = claim()
      let seen: Parameters<TerminalNativeCapture>[0] | undefined
      async function* source(): AsyncIterable<ChatDelta> {
        const spawned = await hostSpawner('/bin/sh', ['-c', 'exit 0'], { cwd: projectDir, env: { PATH: process.env.PATH },
          jail: { root: join(projectDir, '.agent-home'), projectDir, readConfine, network: 'none', backend: 'bwrap' } })
        try { yield { content: 'the answer' } } finally { await spawned.terminate?.(); spawned.release() }
      }
      await run.pump(withRawProcessCapture(source(), run.snapshot(), 'any-harness', projectDir, { values: [] }, async (input) => { seen = input }, null))
      expect(run.snapshot().status).toBe('done')
      expect(seen!.processes).toHaveLength(1)
      expect(seen!.treeGone).toBe(readConfine && hasCgroup() ? true : undefined)
    } finally { rmSync(projectDir, { recursive: true, force: true }) }
  })
})

describe.skipIf(process.platform !== 'linux')('what the Bubblewrap jail says about itself', () => {
  it.each([
    ['fs-jail', { readConfine: true }, true],
    ['write-jail', {}, undefined],
    ['fs-jail with /run granted', { readConfine: true, extraReadablePaths: ['/run'] }, undefined],
  ] as const)('%s', async (_mode, extra, expected) => {
    const projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'run-stops-')))
    try {
      const { extraReadablePaths, ...rest } = { extraReadablePaths: [] as readonly string[], ...extra }
      const wrap = await new LinuxBwrapJail().wrap('/bin/sh', ['-c', 'exit 0'],
        { root: join(projectDir, '.agent-home'), projectDir, network: 'none', ...rest, extraReadablePaths: [...extraReadablePaths] })
      await wrap.cleanup?.()
      expect(wrap.hostSocketsClosed).toBe(expected)
    } finally { rmSync(projectDir, { recursive: true, force: true }) }
  })

  it.each([['the socket itself', true], ['the directory it lies in', false]] as const)('fs-jail with a bound socket, granted by %s', async (_what, itself) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'run-stops-')))
    const projectDir = join(base, 'project'), service = join(base, 'service'), socket = join(service, 's')
    mkdirSync(projectDir); mkdirSync(service)
    const server = createServer()
    const closed = async () => {
      const wrap = await new LinuxBwrapJail().wrap('/bin/sh', ['-c', 'exit 0'], { root: join(projectDir, '.agent-home'), projectDir,
        network: 'none', readConfine: true, extraReadablePaths: [itself ? socket : service] })
      await wrap.cleanup?.()
      return wrap.hostSocketsClosed
    }
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
      expect(await closed()).toBeUndefined()
      await new Promise((resolve) => server.close(resolve))
      expect(await closed()).toBe(true)
    } finally {
      server.close()
      rmSync(base, { recursive: true, force: true })
    }
  })
})

it.skipIf(process.platform !== 'linux')('the host executor hands its stop to the run', async () => {
  const { run } = claim()
  let size = 0
  async function* source(): AsyncIterable<ChatDelta> {
    const spawned = await hostSpawner('/bin/sh', ['-c', 'exit 0'], {})
    size = currentRunStops()!.size
    try { yield { content: 'the answer' } } finally { await spawned.terminate?.(); spawned.release() }
  }
  await run.pump(source())
  expect(size).toBe(1)
  expect(run.snapshot().status).toBe('done')
})
