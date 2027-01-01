/**
 * The two durable writes that close out a retained turn.
 *
 * A turn either produced a terminal run — and its outcome, turn count, and
 * context boundary must land together — or it never became executable, and the
 * session must be left in the state a caller can act on: `unknown` whenever a
 * native child may still exist or a write may have been lost, and the exact
 * prior state only when nothing was started.
 */

import { BackendError, type NativeSession } from '../../backends/types.js'
import type { Run } from '../../runs/registry.js'
import type { SessionStore } from '../store.js'
import { endedTurnBoundary, exitedBoundary } from './context-boundary.js'
import { RetainedSessionError } from './types.js'

export async function commitCompletedTurn(input: {
  store: SessionStore
  sessionId: string
  runId: string
  requestDigest: string
  backend: string
  provider: string
  environmentId: string
  run: Run
  native: NativeSession
  /** The backend's runner continues a session by id in a new process. */
  resumesById: boolean
}): Promise<void> {
  const { store, sessionId, runId, requestDigest, run, native } = input
  const snapshot = run.snapshot()
  store.updateRetainedRun(runId, requestDigest, snapshot)
  const current = store.getRetained(sessionId)
  if (!current || current.runId !== runId) return
  let boundary = current.contextBoundary
  // A turn the runner ended with an error (a usage limit) leaves its session open. The session goes on only from a
  // boundary observed for that very run; without one it stays unknown.
  let continues = snapshot.status === 'done'
  if (continues || (snapshot.status === 'error' && native.lastTurnEnded?.() === true)) {
    const observed = await endedTurnBoundary(native, {
      runId,
      sessionId,
      backend: input.backend,
      provider: input.provider,
      environmentId: input.environmentId,
      executionId: snapshot.executionId ?? runId,
      requestDigest: snapshot.requestDigest,
    })
    continues ||= observed.runId === runId
    if (continues) boundary = observed
  }
  // The runner exited or was stopped inside the turn, by itself or by a cancel. Once its process is gone, its own store
  // holds the session as far as it got, and the next turn reopens it there (RetainedSessionState.reopens), after it
  // waited for the proof that nothing of the old process runs (RetainedTurnRunner.beginTurnNow). A cancelled run said
  // that already, so a close that cannot prove it fails here, and the session is unknown.
  // A cancelled runner that had only just reopened the session, and said nothing yet, still left the earlier turns.
  const answered = native.hasHistory?.() === true || (snapshot.status === 'cancelled' && current.turns > 0)
  const stopped = snapshot.status === 'error' || snapshot.status === 'cancelled'
  const reopens = !continues && stopped && input.resumesById && answered
  if (reopens) {
    await native.close().catch((error) => {
      if (snapshot.status !== 'error') throw error
      console.error(`[cli-bridge] the stopped runner of retained session ${JSON.stringify(sessionId)} is not proven gone:`, error)
    })
    continues = true
    boundary = exitedBoundary({ runId, sessionId, provider: input.provider, environmentId: input.environmentId,
      executionId: snapshot.executionId ?? runId, requestDigest: snapshot.requestDigest }, native.providerSessionId()!)
  }
  // Boundary observation is asynchronous. Re-read immediately before
  // the synchronous SQLite update so a close that won during that wait
  // remains terminal instead of being resurrected as idle.
  const latest = store.getRetained(sessionId)
  if (!latest || latest.runId !== runId) return
  store.updateRetained(sessionId, {
    status:
      // The cancel's own answer may have marked the session before its process was proven gone.
      latest.status === 'running' || (reopens && (latest.status === 'unknown' || latest.status === 'cancelled'))
        ? continues
          ? 'idle'
          : snapshot.status === 'cancelled'
            ? 'cancelled'
            : 'unknown'
        : latest.status,
    turns: continues ? latest.turns + 1 : latest.turns,
    internalId: native.providerSessionId() ?? latest.internalId,
    contextBoundary: boundary,
  })
  // On a single-user Bridge an open session is one of that person's conversations: between turns its runner
  // stays alive and holds no executor slot, so the bound counts running turns. The next turn takes a slot again
  // (admitNativeContinuation). An isolated session keeps its slot until somebody else waits for one
  // (RetainedTurnRunner.offerIdleRunner).
  if (latest.metadata.host_configuration === 'user') native.executorSlot?.park()
}

/**
 * Terminalize a claimed run whose startup or handoff failed, record what is
 * durably known, and rethrow. Always throws.
 */
export async function recoverFailedTurnAdmission(input: {
  store: SessionStore
  sessionId: string
  runId: string
  requestDigest: string
  run: Run
  error: unknown
  /** True once this run owned a native child, so a leftover process may exist. */
  nativeOwnedByRun: boolean
  /** The turn was to reopen a session whose runner is gone; a runner that refuses its id has lost it for good. */
  reopening: boolean
  priorTurns: number
  /**
   * The session's runId before this admission overwrote it. When nothing was
   * started, restore it so the durable context boundary still matches and a
   * later turn can continue (e.g. after `executor_saturated` on resume).
   */
  priorRunId: string | null
}): Promise<never> {
  const { store, sessionId, runId, requestDigest, run } = input
  run.failCanonicalSetup(input.error)
  let cleanupFailure: unknown
  try {
    await run.whenTerminal()
  } catch (failure) {
    cleanupFailure = failure
  }
  const snapshot = run.snapshot()
  let persistenceFailure: unknown
  try {
    store.updateRetainedRun(runId, requestDigest, snapshot)
  } catch (failure) {
    persistenceFailure = failure
  }
  try {
    const current = store.getRetained(sessionId)
    if (current?.runId === runId && current.status !== 'closed') {
      // Exact prior state only when nothing was started: keep the prior runId so
      // verifyRetainedBoundary still sees contextBoundary.runId === record.runId.
      const restorePrior = !input.nativeOwnedByRun && input.priorTurns > 0
      store.updateRetained(sessionId, {
        status:
          cleanupFailure || persistenceFailure
            ? 'unknown'
            : snapshot.status === 'cancelled'
              ? 'cancelled'
              : input.nativeOwnedByRun || (input.reopening && input.error instanceof BackendError && input.error.code === 'upstream')
                ? 'unknown'
                : input.priorTurns > 0
                  ? 'idle'
                  : 'created',
        runId: restorePrior ? input.priorRunId : runId,
      })
    }
  } catch (failure) {
    persistenceFailure ??= failure
  }
  if (cleanupFailure) {
    throw new RetainedSessionError(
      `native session cleanup failed: ${cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure)}`,
      502,
      'close_failed',
    )
  }
  if (persistenceFailure) {
    throw new RetainedSessionError(
      `retained run failure could not be durably recorded: ${persistenceFailure instanceof Error ? persistenceFailure.message : String(persistenceFailure)}`,
      502,
      'unknown_session',
    )
  }
  throw input.error
}
