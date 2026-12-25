/**
 * Proof that a continuation resumes the same provider context it left.
 *
 * Between two turns the provider may compact, fork, or lose its history. A
 * retained turn is therefore only continued after the child re-states a
 * boundary identical to the one recorded at the end of the previous turn, and
 * an unobservable boundary is recorded as `unverified` rather than assumed
 * good.
 */

import {
  NativeContextBoundaryProofSchema,
  canonicalCandidateDigest,
  canonicalCandidateJson,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import type { NativeSession } from '../../backends/types.js'
import type { RetainedSessionRecord } from '../store.js'
import { RetainedSessionError } from './types.js'

const NATIVE_BOUNDARY_TIMEOUT_MS = 5_000

export type RetainedBoundaryFailure = 'unverified' | 'boundary_mismatch'

/** Carries the observed proof without changing the legacy HTTP error shape. */
export class RetainedBoundaryError extends RetainedSessionError {
  constructor(
    message: string,
    status: number,
    code: string,
    readonly failure: RetainedBoundaryFailure,
    readonly actualBoundary?: NativeContextBoundaryProof,
    /** The durable proof of the session's source run that the refused request was held to. */
    readonly durableBoundary?: NativeContextBoundaryProof,
  ) {
    super(message, status, code)
    this.name = 'RetainedBoundaryError'
  }

  /**
   * What a refused turn's error body says about the session: the durable boundary of its source run, and the
   * live boundary bound to that same run. A caller continues from `actual_boundary` through the native
   * continuation endpoint, naming the source run, without parsing the message.
   */
  boundaries(): { expected_boundary: NativeContextBoundaryProof; actual_boundary: NativeContextBoundaryProof } | undefined {
    if (this.failure !== 'boundary_mismatch' || !this.durableBoundary || !this.actualBoundary) return undefined
    return {
      expected_boundary: this.durableBoundary,
      actual_boundary: NativeContextBoundaryProofSchema.parse({
        ...this.durableBoundary,
        boundary: this.actualBoundary.boundary,
        observedAt: this.actualBoundary.observedAt,
      }),
    }
  }
}

export async function observeNativeBoundary(
  native: NativeSession,
  input: {
    runId: string
    provider: string
    environmentId: string
    sessionId: string
    executionId: string
    requestDigest: string
  },
): Promise<NativeContextBoundaryProof | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), NATIVE_BOUNDARY_TIMEOUT_MS)
    timer.unref?.()
  })
  try {
    let request: Promise<NativeContextBoundaryProof | null>
    try {
      request = Promise.resolve(native.contextBoundary(input)).catch(() => null)
    } catch {
      return null
    }
    return await Promise.race([request, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Refuse a continuation whose provider boundary is absent, changed, or unprovable.
 *
 * The live boundary is compared with the durable record's, or with `named` when the caller named
 * another boundary of the same source run (see retainedBoundaryBinding): the caller then continues
 * only from where the native session is now.
 */
export async function verifyRetainedBoundary(
  native: NativeSession,
  record: RetainedSessionRecord,
  runId: string,
  current: { provider: string; environmentId: string; executionId: string; requestDigest: string },
  named?: NativeContextBoundaryProof,
): Promise<NativeContextBoundaryProof> {
  const expected = record.contextBoundary
  const parsedExpected = expected ? NativeContextBoundaryProofSchema.safeParse(expected) : null
  if (
    !parsedExpected?.success ||
    !record.runId ||
    parsedExpected.data.runId !== record.runId ||
    parsedExpected.data.provider !== current.provider ||
    parsedExpected.data.environmentId !== current.environmentId ||
    parsedExpected.data.sessionId !== record.id
  ) {
    throw new RetainedBoundaryError(
      'retained turn is unverified; the provider boundary must be proven before another turn',
      501,
      'capability_denied',
      'unverified',
    )
  }
  const observed = await observeNativeBoundary(native, {
    runId,
    sessionId: record.id,
    ...current,
  })
  const parsedObserved = observed ? NativeContextBoundaryProofSchema.safeParse(observed) : null
  if (
    !parsedObserved?.success ||
    parsedObserved.data.runId !== runId ||
    parsedObserved.data.provider !== current.provider ||
    parsedObserved.data.environmentId !== current.environmentId ||
    parsedObserved.data.sessionId !== record.id ||
    parsedObserved.data.executionId !== current.executionId ||
    parsedObserved.data.requestDigest !== current.requestDigest ||
    canonicalCandidateJson(parsedObserved.data.boundary) !== canonicalCandidateJson((named ?? parsedExpected.data).boundary)
  ) {
    throw new RetainedBoundaryError(
      'retained turn boundary changed or could not be verified',
      409,
      'context_boundary_mismatch',
      parsedObserved?.success ? 'boundary_mismatch' : 'unverified',
      parsedObserved?.success ? parsedObserved.data : undefined,
      parsedExpected.data,
    )
  }
  return parsedObserved.data
}

export interface RetainedBoundaryBinding {
  readonly durable: NativeContextBoundaryProof
  readonly named?: NativeContextBoundaryProof
}

/**
 * Bind a caller's expected proof to the durable proof of the session's source run, inside the turn lane.
 *
 * `named` is the caller's proof when it expects another boundary of that same run. The durable proof goes stale when
 * the runner takes a turn by itself outside any Bridge turn; a caller that names the boundary this Bridge
 * reported as actual in its `boundary_mismatch` refusal has acknowledged that move. Such a boundary is decided
 * against the live native session (verifyRetainedBoundary), never accepted from the caller alone.
 */
export function retainedBoundaryBinding(
  record: RetainedSessionRecord,
  expected: NativeContextBoundaryProof,
): RetainedBoundaryBinding {
  const parsed = record.contextBoundary
    ? NativeContextBoundaryProofSchema.safeParse(record.contextBoundary)
    : null
  if (
    !parsed?.success ||
    !record.runId ||
    parsed.data.runId !== record.runId ||
    parsed.data.provider !== expected.provider ||
    parsed.data.environmentId !== expected.environmentId ||
    parsed.data.sessionId !== record.id ||
    parsed.data.executionId !== expected.executionId ||
    parsed.data.requestDigest !== expected.requestDigest
  ) {
    throw new RetainedBoundaryError(
      'retained turn is unverified; the durable provider boundary is not valid',
      501,
      'capability_denied',
      'unverified',
    )
  }
  if (canonicalCandidateJson(parsed.data) === canonicalCandidateJson(expected)) {
    return { durable: parsed.data }
  }
  if (expected.runId !== parsed.data.runId || expected.sessionId !== parsed.data.sessionId) {
    throw staleBoundaryExpectation(parsed.data)
  }
  return { durable: parsed.data, named: expected }
}

/** The refusal of an expectation that is not the durable boundary and cannot be checked live. */
export function staleBoundaryExpectation(durable: NativeContextBoundaryProof): RetainedBoundaryError {
  return new RetainedBoundaryError(
    'native continuation expected a stale context boundary',
    409,
    'context_boundary_mismatch',
    'boundary_mismatch',
    durable,
    durable,
  )
}

/** Where a run left a session whose runner is gone: the end of the runner's own store for it. */
export function exitedBoundary(
  run: { runId: string; provider: string; environmentId: string; sessionId: string; executionId: string; requestDigest: string },
  nativeSessionId: string,
): Record<string, unknown> {
  return NativeContextBoundaryProofSchema.parse({
    ...run,
    boundary: { kind: 'revision', revision: `exited:${nativeSessionId}:${canonicalCandidateDigest(run.runId).slice(7, 39)}` },
    observedAt: new Date().toISOString(),
  }) as unknown as Record<string, unknown>
}

/** The boundary to persist for a turn the runner ended; never throws. */
export async function endedTurnBoundary(
  native: NativeSession,
  input: {
    runId: string
    sessionId: string
    backend: string
    provider: string
    environmentId: string
    executionId: string
    requestDigest: string
  },
): Promise<Record<string, unknown>> {
  const proof = await observeNativeBoundary(native, {
    runId: input.runId,
    provider: input.provider,
    environmentId: input.environmentId,
    sessionId: input.sessionId,
    executionId: input.executionId,
    requestDigest: input.requestDigest,
  })
  const parsed = proof ? NativeContextBoundaryProofSchema.safeParse(proof) : null
  return parsed?.success &&
    parsed.data.runId === input.runId &&
    parsed.data.provider === input.provider &&
    parsed.data.environmentId === input.environmentId &&
    parsed.data.sessionId === input.sessionId &&
    parsed.data.executionId === input.executionId &&
    parsed.data.requestDigest === input.requestDigest
    ? (parsed.data as unknown as Record<string, unknown>)
    : { status: 'unverified', reason: `${input.backend} native state did not expose a verifiable revision` }
}
