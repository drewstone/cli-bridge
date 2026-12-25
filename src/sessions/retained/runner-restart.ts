/**
 * One turn across the runner processes that serve it.
 *
 * A runner can die inside a turn: the host runs out of memory, or the process crashes. Claude Code and Codex keep
 * the session on disk as far as it got, so a new process can reopen it by id and finish the turn. Without this the
 * turn failed there, and an agent nobody was watching stood still until the next message.
 */
import type { StreamEvent } from '@tangle-network/agent-interface'
import type { NativeSession } from '../../backends/types.js'

/** A runner that keeps dying is not helped by starting it again. */
const MAX_RESTARTS = 3

export const RESTARTED_RUNNER_PROMPT = 'Your process stopped unexpectedly while you were working and has been started '
  + 'again. This conversation is complete up to that point, but your last step may have been cut off: check what it did '
  + 'before you repeat it. Then carry on with the request you were working on.'

type TurnEvent = { event: StreamEvent }

export async function* turnAcrossRestarts(input: {
  runner: NativeSession
  signal: AbortSignal
  /** This backend's runner continues a session by id in a new process. */
  resumesById: boolean
  /** The turn on one runner: the caller's message, or after a restart the request to carry on. */
  turn(runner: NativeSession, restarted: boolean): AsyncIterable<TurnEvent>
  /** Let go of the dead runner and reopen its session in a new one. */
  restart(dead: NativeSession): Promise<NativeSession>
}): AsyncIterable<TurnEvent> {
  let { runner } = input
  for (let restarts = 0; ; restarts++) {
    // The runner answered, so its store holds the message this turn asked, and starting it again got further.
    let progressed = false
    let failure: Extract<StreamEvent, { type: 'status' }> | null = null
    let thrown: { error: unknown } | null = null
    try {
      for await (const item of input.turn(runner, restarts > 0)) {
        const { event } = item
        if (event.type === 'status' && event.status === 'failed') { failure = event; continue }
        if (event.type === 'status' && event.status === 'started' && restarts > 0) continue
        progressed ||= event.type === 'message.part.updated'
        yield item
      }
    } catch (error) {
      thrown = { error }
    }
    if (!thrown && !failure) return
    if (await exited(runner, input.signal)) {
      const resumable = input.resumesById && runner.hasHistory?.() === true
      if (resumable && progressed && restarts < MAX_RESTARTS) {
        try {
          runner = await input.restart(runner)
          yield { event: { type: 'warning', code: 'runner_restarted',
            message: 'The agent stopped unexpectedly and was started again. It kept its conversation and is carrying on.' } }
          continue
        } catch (cause) {
          console.error('[cli-bridge] a runner that stopped inside a turn could not be started again:', cause)
        }
      }
      const reason = thrown?.error instanceof Error ? thrown.error.message : failure?.detail ?? 'no reason given'
      const explained = resumable
        ? `The agent stopped unexpectedly (${reason}). Its conversation is kept: send a message and it carries on. Its last step may not have finished.`
        : runner.hasHistory?.() === false ? `The agent stopped before it did anything (${reason}). Send the message again.` : reason
      if (failure) failure = { ...failure, detail: explained }
      if (thrown?.error instanceof Error) thrown.error.message = explained
    }
    if (failure && !input.signal.aborted) yield { event: failure }
    if (thrown) throw thrown.error
    return
  }
}

/** The process is gone and nobody asked it to stop. A turn can fail just before its process is seen to end. */
async function exited(runner: NativeSession, signal: AbortSignal): Promise<boolean> {
  if (!runner.isClosed() && !signal.aborted) {
    let timer: NodeJS.Timeout | undefined
    let unsubscribe = (): void => {}
    await new Promise<void>((resolve) => {
      // A runner that ended the turn itself, as at a usage limit, normally lives on.
      timer = setTimeout(resolve, runner.lastTurnEnded?.() === true ? 500 : 2_000)
      unsubscribe = runner.onClose(() => resolve())
    })
    clearTimeout(timer)
    unsubscribe()
  }
  return runner.isClosed() && !signal.aborted
}
