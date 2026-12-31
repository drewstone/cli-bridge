/**
 * A run names its ending only after its processes were proven gone, and it never waits for ever for that proof.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import type { ChatDelta } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'
import { spawnCaptured, withRawProcessCapture, type TerminalNativeCapture } from '../src/executors/raw-capture.js'
import { currentRunStops, type ProvenStop } from '../src/executors/run-stops.js'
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
    return { seen: seen!, status: run.snapshot().status }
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
    const { seen, status } = await capture([failed], 'setTimeout(()=>{},60000)')
    expect(status).toBe('unknown')
    expect(seen.processIds).toHaveLength(1)
    expect(seen.processes).toHaveLength(0)
    expect(seen).not.toHaveProperty('treeGone')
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
