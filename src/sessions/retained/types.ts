/** Public value shapes of the retained-session surface. */

import type { AgentEnvironmentCapabilities, AgentProfile } from '@tangle-network/agent-interface'
import type { BackendRegistry } from '../../backends/registry.js'
import type { RunRegistry, RunSnapshot } from '../../runs/registry.js'
import type { RetainedSessionRecord, RetainedSessionStatus, SessionStore } from '../store.js'

/** The environment and provider id this bridge publishes on every run reference. */
export const ENVIRONMENT_ID = 'cli-bridge'

export class RetainedSessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
    this.name = 'RetainedSessionError'
  }
}

export type RetainedControlAcknowledgement = {
  operationId: string
  kind: 'steer' | 'cancel'
  sessionId: string
  runId: string
  status:
    | 'accepted'
    | 'cancelled'
    | 'already_terminal'
    | 'pending'
    | 'unknown_run'
    | 'capability_denied'
    | 'conflict'
    | 'effect_unknown'
  message?: string
  retryable?: false
  existingRequestDigest?: `sha256:${string}`
}

export interface RetainedTurnResult {
  session: RetainedSessionRecord
  run: DurableRetainedRunSnapshot
  contextBoundary: Record<string, unknown> | null
}

export interface RetainedRunCoordinates {
  provider: string
  environmentId: string
}

export type DurableRetainedRunSnapshot =
  | RunSnapshot
  | {
      readonly id: string
      readonly executionId: string
      readonly requestDigest: string
      readonly status: 'unknown'
      readonly state: 'detached'
      readonly terminal: false
      readonly sessionId: string
      readonly provider: string
      readonly environmentId: string
      readonly model?: string
    }

export interface RetainedSessionView {
  id: string
  object: 'session'
  create_request_digest: string
  backend: string
  model: string
  status: RetainedSessionStatus
  run_id: string | null
  internal_session_id: string | null
  turns: number
  created_at: string
  updated_at: string
  capabilities: AgentEnvironmentCapabilities
  /** Whose runner setup this session loads: the caller's only (`isolated`) or the host user's too (`user`). */
  host_configuration: 'isolated' | 'user'
  profile_materialization_receipt: Record<string, unknown> | null
  context_boundary: Record<string, unknown> | null
  /** Controls changed mid-session (`POST /v1/sessions/:id/controls`), which every later runner of the session applies. */
  controls?: Partial<Record<'model' | 'effort' | 'mode', string>>
  run?: DurableRetainedRunSnapshot
}

export interface RetainedSessionServiceOptions {
  rawCaptureDir?: string | null
  observeJournal?: import('../../backends/types.js').RetainedLaunchCapture['observe']
  admitSubscription?: (request: import('../../backends/types.js').ChatRequest, backend: string, signal: AbortSignal) => Promise<void>
  /**
   * The Bridge's `BRIDGE_SUBSCRIPTIONS_ONLY`. A runner's subscription is admitted for the model it was launched with,
   * so a mid-session model change, which no admission can re-check against that launch, is refused.
   */
  subscriptionsOnly?: boolean
  prepareNativeCoordination?: (request: import('../../backends/types.js').ChatRequest, backend: string, signal: AbortSignal) => Promise<() => void>
  /** Resolve the host jail before runner setup or a command-list read. */
  resolveNativeJail?: (request: import('../../backends/types.js').ChatRequest, backend: string) => import('../../backends/types.js').ChatRequest['jailSpec']
  store: SessionStore
  registry: BackendRegistry
  runs: RunRegistry
  /** Writes the change ledger rows of each turn; absent means none are written. */
  changes?: import('../../change-ledger/recorder.js').ChangeRecorder
  /** The Bridge's `BRIDGE_HOST_CONFIGURATION`; absent means `isolated`. */
  hostConfiguration?: 'isolated' | 'user'
  /** The Bridge's `BRIDGE_INTERACTION_POLICY`: it answers every turn's prompts; absent, the session and the turn choose. */
  interactionPolicy?: 'unattended-allow' | 'unattended-deny'
  inputQueueMaxDepth?: number
  inputQueueTimeoutMs?: number
  healthProbeTimeoutMs?: number
}

export interface RetainedContextTransferDestination {
  provider: string
  environmentId: string
  sessionId: string
  runId: string
  executionId: string
  model: string
  profile: AgentProfile | undefined
  cwd?: string
  executionKind?: 'host' | 'sandbox'
}
