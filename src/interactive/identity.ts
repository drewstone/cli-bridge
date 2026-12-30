/**
 * The public identity of one interactive session: its preparation receipt and its control claim.
 *
 * Both are built the way the sandbox sidecar builds its own, so a client validates a Bridge session
 * with the code it already has. The receipt holds identities and digests only: no profile contents,
 * no paths, no environment.
 */

import {
  type AgentExactRunControlRef,
  type AgentExecutionPreparationReceipt,
  type AgentProfile,
  agentExecutionPreparationReceiptSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentInteractiveSessionControlClaim,
  AgentInteractiveSessionRef,
} from '@tangle-network/agent-interface/environment-provider'
import type { InteractiveRunner } from './launch.js'

const PREPARATION_TTL_MS = 24 * 60 * 60 * 1000
export const CONTROL_CLAIM_TTL_MS = 15 * 60 * 1000
export const BRIDGE_HOLDER = 'cli-bridge'
const WORKSPACE_PROVIDER = 'cli-bridge'

export function buildPreparationReceipt(input: {
  run: AgentExactRunControlRef
  incarnationId: string
  runner: InteractiveRunner
  profile: AgentProfile
  model?: string
  nowMs: number
}): AgentExecutionPreparationReceipt {
  const profileDigest = canonicalAgentProfileDigest(input.profile)
  const leaseId = `interactive:${input.run.sessionId}:${input.incarnationId}`
  const sourceSnapshotPolicy = {
    kind: 'provider-declared' as const,
    name: 'cli-bridge-interactive-workspace',
    version: 1,
    digest: canonicalCandidateDigest({ kind: 'cli-bridge-interactive-workspace-policy', version: 1 }),
  }
  const material = {
    kind: 'agent-execution-preparation' as const,
    schemaVersion: 1 as const,
    preparationId: `interactive-preparation:${input.incarnationId}`,
    requestDigest: input.run.requestDigest,
    // The terminal runs with the user's own setup; the profile is applied as requested or refused.
    authoredProfileDigest: profileDigest,
    effectiveProfileDigest: profileDigest,
    backend: input.runner,
    harness: input.runner,
    harnessVersion: 'host-installed',
    resolvedModel: { requested: input.model ?? '', resolved: input.model ?? 'runner-default' },
    workspace: {
      leaseId,
      provider: WORKSPACE_PROVIDER,
      identityDigest: canonicalCandidateDigest({ provider: WORKSPACE_PROVIDER, leaseId }),
      // The session works in the caller's own directory; nothing is copied or isolated.
      isolation: 'shared' as const,
      sourceSnapshotDigest: canonicalCandidateDigest({
        kind: 'cli-bridge-interactive-source-snapshot', sessionId: input.run.sessionId, policy: sourceSnapshotPolicy.digest,
      }),
      sourceSnapshotPolicy,
      preparedWorkspaceDigest: canonicalCandidateDigest({
        kind: 'cli-bridge-interactive-prepared-workspace', sessionId: input.run.sessionId, profileDigest,
      }),
      profileActivationDigest: canonicalCandidateDigest({ kind: 'cli-bridge-interactive-profile-activation', profileDigest }),
    },
    axisResults: [],
    executionPlanDigest: canonicalCandidateDigest({
      kind: 'cli-bridge-interactive-execution-plan', harness: input.runner, profileDigest,
      ...(input.model === undefined ? {} : { model: input.model }),
    }),
    materializer: { name: 'cli-bridge-interactive', version: 'user-setup' },
    expiresAtMs: input.nowMs + PREPARATION_TTL_MS,
  }
  return agentExecutionPreparationReceiptSchema.parse({ ...material, digest: canonicalCandidateDigest(material) })
}

/**
 * A control claim for one exact process. Generation one is the Bridge's own bootstrap lease, so the
 * first coordinator claims with `expectedGeneration: 1`.
 */
export function buildControlClaim(
  ref: AgentInteractiveSessionRef,
  nowMs: number,
  claim: { generation: number; holderId: string; leaseId: string },
): AgentInteractiveSessionControlClaim {
  return {
    refDigest: canonicalCandidateDigest(ref),
    generation: claim.generation,
    leaseId: claim.leaseId,
    holderId: claim.holderId,
    expiresAt: new Date(nowMs + CONTROL_CLAIM_TTL_MS).toISOString(),
  }
}
