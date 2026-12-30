/**
 * One host command below a parent that outlives it (runner-parent.mjs), for a host where the Bridge cannot make a
 * cgroup, such as a box without /sys/fs/cgroup.
 *
 * Claude Code starts each tool in a session of its own. While the runner itself took in what its tools left, killing
 * the runner sent those tools to init, where nothing connects them to it: a command went on beside the next runner of
 * the same session. The parent keeps them, kills them when the command ends, and says so before it ends itself.
 */
import type { ChildProcess } from 'node:child_process'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { killDescendants, subreaperHelper } from './subreaper.js'
import { trySignal, waitForExitOrTimeout } from './process-tree.js'

const PARENT = fileURLToPath(new URL('./runner-parent.mjs', import.meta.url))
/** The parent looks for what the command left for 2 s at most. */
const PARENT_END_MS = 3_000

/** How to start the command below its parent. */
export function withParent(bin: string, args: readonly string[]): { bin: string; args: string[] } {
  return { bin: subreaperHelper(), args: [process.execPath, PARENT, bin, ...args] }
}

export class ParentedCommand {
  private report = ''
  private readonly reported: Promise<void>

  /** `child` is the parent, started with a fourth pipe for its report. */
  constructor(private readonly child: ChildProcess) {
    const pipe = child.stdio[3] as Readable
    pipe.on('data', (chunk) => { this.report += String(chunk) })
    pipe.on('error', () => {})
    this.reported = new Promise((resolve) => { pipe.once('close', () => resolve()) })
    // The parent stays to clean up, so a signal for the command goes to the group they share.
    child.kill = (signal = 'SIGTERM') => this.running() && trySignal(-child.pid!, signal as NodeJS.Signals)
  }

  /** Once the parent has ended: whether something the command started may still run. */
  leftBehind(): boolean {
    // A parent that was stopped before it started the command has nothing to report.
    return this.report !== '' && !this.report.endsWith('gone')
  }

  /**
   * End the command, then everything below its parent. Rejects when this call could not end it all. The parent
   * may be gone then, so a later call finds nothing more to do.
   */
  async stop(): Promise<void> {
    const wasRunning = this.running()
    if (wasRunning) {
      this.child.kill('SIGTERM')
      await waitForExitOrTimeout(this.child)
      if (this.running()) {
        await killDescendants(this.child.pid!)
        await waitForExitOrTimeout(this.child, PARENT_END_MS)
      }
    }
    if (!this.running()) await this.reported
    if (this.running() || (wasRunning && this.leftBehind())) {
      throw new Error(`processes below ${this.child.pid} may still run after termination`)
    }
  }

  private running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null
  }
}
