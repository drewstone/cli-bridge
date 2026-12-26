import { BackendReportedFailureError } from '../runs/error-shape.js'
import type { BackendFailureReason } from './types.js'
import type { ProcessExit } from './process-lines.js'

/** What the CLIs say when the account they run on is signed out or its login has expired. */
export const LOGIN_REFUSED = /not logged in|not authenticated|authentication (?:failed|required)|invalid (?:api key|token)|login required|please run \/login|OAuth session expired|sign in again|401 unauthorized/i

/** A native result is provisional until its one-shot harness process exits successfully. */
export function classifyHarnessFailure(exit: ProcessExit, diagnostic: string): BackendFailureReason | undefined {
  if (exit.code === 0 && exit.signal === null) return undefined
  const message = diagnostic.trim() || `harness ${exit.signal ? `terminated by ${exit.signal}` : `exited ${exit.code ?? 'without status'}`}`
  const type = /model_not_found|unknown model|invalid model|model[^\n]*(?:not found|does not exist|not available)/i.test(message)
    ? 'MODEL_NOT_FOUND'
    : LOGIN_REFUSED.test(message)
      ? 'SEAT_NOT_LOGGED_IN'
      : 'NODE_DOWN'
  return { type, message }
}

export function throwHarnessFailure(reason: BackendFailureReason): never {
  throw new BackendReportedFailureError(reason.message, reason.type)
}
