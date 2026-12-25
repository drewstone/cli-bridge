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
/** The turn can fail just before the process is seen to end. */
const EXIT_WAIT_MS = 2_000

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
    let failure: TurnEvent | null = null
    try {
      for await (const item of input.turn(runner, restarts > 0)) {
        const { event } = item
        if (event.type === 'status' && event.status === 'failed') { failure = item; continue }
        if (event.type === 'status' && event.status === 'started' && restarts > 0) continue
        progressed ||= event.type === 'message.part.updated'
        yield item
      }
      if (failure) yield failure
      return
    } catch (error) {
      if (progressed && restarts < MAX_RESTARTS && input.resumesById && await exited(runner, input.signal)) {
        try {
          runner = await input.restart(runner)
          yield { event: { type: 'warning', code: 'runner_restarted',
            message: 'The agent stopped unexpectedly and was started again. It kept its conversation and is carrying on.' } }
          continue
        } catch (cause) {
          console.error('[cli-bridge] a runner that stopped inside a turn could not be started again:', cause)
        }
      }
      if (failure && !input.signal.aborted) yield failure
      throw error
    }
  }
}

/** The process is gone, nobody asked it to stop, and its own store holds the session. */
async function exited(runner: NativeSession, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || runner.hasHistory?.() !== true || runner.lastTurnEnded?.() === true) return false
  if (!runner.isClosed()) {
    let timer: NodeJS.Timeout | undefined
    let unsubscribe = (): void => {}
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, EXIT_WAIT_MS)
      unsubscribe = runner.onClose(() => resolve())
    })
    clearTimeout(timer)
    unsubscribe()
  }
  return runner.isClosed() && !signal.aborted
}
