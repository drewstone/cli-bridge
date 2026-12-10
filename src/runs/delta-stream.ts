/**
 * The OpenAI face of a run: `ChatDelta`s appended to the replay log.
 *
 * Its whole job is that a terminal failure never reaches a caller bare. A
 * failure arrives two ways — thrown, or yielded as `{ finish_reason: 'error' }`
 * — and both have to end with a reason on the terminal delta and a recorded
 * failure the reader can turn into a real HTTP status.
 */

import type { ChatDelta, ChatRequest } from '../backends/types.js'
import { BackendReportedFailureError, describeRunFailure, reasonForTerminalDelta } from './error-shape.js'
import type { RunReplayLog } from './replay-log.js'
import type { RunStatus } from './types.js'
import { FinalOutput } from './final-output.js'

export interface DeltaStreamHost {
  readonly runId: string
  /** The run's own abort signal; only explicit cancellation raises it. */
  readonly signal: AbortSignal
  /** First failure wins — used when a yielded terminal delta carries a reason. */
  recordFailure(error: unknown): void
  /** Replace the recorded failure; a thrown failure supersedes a yielded one. */
  setFailure(error: unknown): void
  /** A failure before any output — the only kind that can replace the body. */
  setSetupError(error: unknown): void
  /** Mark the run unknown when replay persistence cannot commit an event. */
  markDurabilityUnknown(error: unknown): void
  finish(status: Exclude<RunStatus, 'running'>): Promise<void>
}

export interface DeltaStreamOptions {
  terminalReceipt?: () => ChatDelta['profile_materialization'] | undefined
  requireFinalOutput?: boolean
}

/** Bind the chat request's terminal evidence and JSON contract at the common stream boundary. */
export function chatCompletionDeltaOptions(
  request: Pick<ChatRequest, 'profile_materialization_receipt' | 'responseFormat'>,
): DeltaStreamOptions {
  return {
    terminalReceipt: () => request.profile_materialization_receipt,
    requireFinalOutput: request.responseFormat?.type === 'json_object',
  }
}

export class DeltaRunStream {
  constructor(
    private readonly log: RunReplayLog,
    private readonly host: DeltaStreamHost,
    private readonly options: DeltaStreamOptions = {},
  ) {}

  /**
   * Consume the backend exactly once, independently from attached readers.
   *
   * Only the thrown path was covered originally, and the yielded one is the
   * one that reached callers: the loop appended the bare delta, `finish()`
   * recorded status `error`, and no failure was recorded — so the reader had
   * nothing to report and answered HTTP 200 with `content: ""`. Normalizing
   * inside this loop is what makes the invariant hold for backends that do not
   * exist yet.
   */
  async pump(source: AsyncIterable<ChatDelta>, options: DeltaStreamOptions = this.options): Promise<void> {
    try {
      let outcome: 'done' | 'error' = 'done'
      const final = new FinalOutput()
      let terminal: Pick<ChatDelta, 'finish_reason'> | undefined
      for await (const delta of source) {
        final.observe(delta)
        const failed = delta.finish_reason === 'error' || delta.finish_reason === 'timeout'
        if (delta.finish_reason && !failed) {
          const { finish_reason, ...evidence } = delta
          terminal = { finish_reason }
          if (Object.keys(evidence).length) await this.log.append(evidence)
        } else await this.log.append(this.withTerminalReason(delta))
        if (delta.finish_reason === 'error' || delta.finish_reason === 'timeout') {
          outcome = 'error'
        }
      }
      if (outcome === 'done' && !this.host.signal.aborted) {
        const output = final.result(options.requireFinalOutput === true)
        if (terminal || output) await this.log.append({ ...terminal, ...output })
      }
      await this.host.finish(this.host.signal.aborted ? 'cancelled' : outcome)
    } catch (error) {
      if (this.host.signal.aborted) {
        await this.host.finish('cancelled')
      } else {
        this.host.setFailure(error)
        if (this.log.lastSeq() === 0) this.host.setSetupError(error)
        // The reason rides ON the terminal delta, so it survives buffering,
        // replay and reconnect. A bare `{ finish_reason: 'error' }` left the
        // caller with an empty completion whose only explanation was in this
        // process's stdout.
        try {
          const receipt = options.terminalReceipt?.()
          if (receipt) await this.log.append({ profile_materialization: receipt })
          await this.log.append({ finish_reason: 'error', error: describeRunFailure(error) })
          await this.host.finish('error')
        } catch (persistenceError) {
          this.host.setFailure(persistenceError)
          this.host.markDurabilityUnknown(persistenceError)
          await this.host.finish('unknown')
        }
        console.error(`[cli-bridge] run ${this.host.runId} failed:`, error)
      }
    }
  }

  /** Commit a claimed run whose admission/backend setup failed before `pump()`. */
  async failSetup(error: unknown): Promise<void> {
    this.host.setSetupError(error)
    this.host.setFailure(error)
    try {
      await this.log.append({ finish_reason: 'error', error: describeRunFailure(error) })
      await this.host.finish(this.host.signal.aborted ? 'cancelled' : 'error')
    } catch (persistenceError) {
      this.host.markDurabilityUnknown(persistenceError)
      await this.host.finish('unknown')
    }
  }

  /**
   * Give a yielded terminal failure the reason it must carry, and record it as
   * the run's failure so the reader can turn it into a real HTTP status.
   *
   * Cancellation is deliberately excluded: the caller asked for it, `finish()`
   * already records status `cancelled`, and calling it a failure would make a
   * granted request read as a fault. The delta still gets a reason, so a reader
   * can tell a cancelled run from an empty answer.
   */
  private withTerminalReason(delta: ChatDelta): ChatDelta {
    const finishReason = delta.finish_reason
    if (finishReason !== 'error' && finishReason !== 'timeout') return delta
    if (this.host.signal.aborted) {
      return {
        ...delta,
        error: delta.error ?? {
          message: `run ${this.host.runId} was cancelled by the caller before it produced a terminal answer`,
          type: 'run_cancelled',
        },
      }
    }
    const reason = reasonForTerminalDelta(finishReason, delta.error, 'the backend')
    this.host.recordFailure(new BackendReportedFailureError(reason.message, reason.type, {
      nativeProvider: reason.resetAt === undefined ? undefined : { resetAt: reason.resetAt },
    }))
    return { ...delta, error: reason }
  }
}
