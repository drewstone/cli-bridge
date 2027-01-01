/**
 * What became of the processes one run started.
 *
 * How a turn ended does not say that its processes are gone: a backend stops its runner while it winds down, and goes
 * on when that stop fails. So an executor hands the stop of every process it starts to the run it starts it for, and
 * the run asks for the proof before it names its ending.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ChildProcess } from 'node:child_process'
import { waitForExitOrTimeout } from './process-tree.js'

/** A probe ends by a limit of its own that is shorter than this. */
const PROBE_END_MS = 10_000

/**
 * `emptied`: the command ran in a jail that closes off the host's services, and the kernel reported the cgroup that
 * held it and everything it started as empty.
 * `stopped`: the command and everything the executor holds for it are gone.
 */
export type ProvenStop = 'emptied' | 'stopped'

const current = new AsyncLocalStorage<RunStops>()

export class RunStops {
  private readonly processes: Array<{ stop: () => Promise<ProvenStop>; proof?: ProvenStop }> = []

  /** How many processes were started for this run. */
  get size(): number {
    return this.processes.length
  }

  /** Whether every process was proven gone, without stopping any now. */
  get proven(): boolean {
    return this.processes.every(({ proof }) => proof !== undefined)
  }

  add(stop: () => Promise<ProvenStop>): void {
    this.processes.push({ stop })
  }

  /** Read `source` with every process an executor starts for it recorded here. */
  own<T>(source: AsyncIterable<T>): AsyncIterable<T> {
    return {
      [Symbol.asyncIterator]: () => {
        const iterator = current.run(this, () => source[Symbol.asyncIterator]())
        return {
          next: () => current.run(this, () => iterator.next()),
          return: async (value?: unknown) => {
            await current.run(this, async () => { await iterator.return?.(value) })
            return { done: true as const, value: undefined }
          },
        }
      },
    }
  }

  /**
   * Stop whatever still runs and say what is proven. Each executor bounds its own stop, so this always answers.
   * A stop that failed is tried again by the next call; a proven one is not repeated.
   */
  async settle(): Promise<ProvenStop | 'unconfirmed'> {
    const proofs = await Promise.all(this.processes.map(async (entry) => {
      try {
        entry.proof ??= await entry.stop()
        return entry.proof
      } catch {
        return 'unconfirmed' as const
      }
    }))
    if (proofs.includes('unconfirmed')) return 'unconfirmed'
    return proofs.length > 0 && proofs.every((proof) => proof === 'emptied') ? 'emptied' : 'stopped'
  }
}

/** The record of the run whose source is being read, or undefined outside one. */
export function currentRunStops(): RunStops | undefined {
  return current.getStore()
}

/**
 * Hand one process to the run it was started for. A probe may be shared by several runs and ends by its own limit, so
 * a run gives it time to end before it stops it. An empty cgroup counts as `emptied` only for a command whose jail
 * says `hostSocketsClosed`.
 */
export function recordRunStop(
  child: ChildProcess,
  { probe, hostSocketsClosed }: { probe?: true; hostSocketsClosed?: true },
  stop: () => Promise<ProvenStop>,
): void {
  current.getStore()?.add(async () => {
    if (probe && child.pid !== undefined && child.exitCode === null && child.signalCode === null) await waitForExitOrTimeout(child, PROBE_END_MS)
    const proof = await stop()
    return hostSocketsClosed ? proof : 'stopped'
  })
}

/** Run `start` as no run's work. */
export function outsideRunStops<T>(start: () => T): T {
  return current.exit(start)
}
