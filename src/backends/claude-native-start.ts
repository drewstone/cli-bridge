import { randomUUID } from 'node:crypto'
import {
  agentOutputSchema,
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
} from '@tangle-network/agent-interface'
import { CLAUDE_ARGV_LIMIT_BYTES, ClaudeBackend } from './claude.js'
import { ClaudeNativeSession } from './claude-native-session.js'
import type { ChatRequest, NativeSession, NativeSessionBackend } from './types.js'
import { BackendError } from './types.js'
import { admitNativeSubscription } from './profile-support.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertModeSupported } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'

const ACK_TIMEOUT_CAP_MS = 30_000

/**
 * Claude Code with one retained process per session. Like Pi's, a retained
 * session is interactive: every tool asks the caller (`--permission-prompt-tool
 * stdio`), and a turn that does not admit `permission` has each prompt denied.
 * One-shot `byob` keeps skipping prompts.
 */
export class ClaudeNativeBackend extends ClaudeBackend implements NativeSessionBackend {
  readonly nativeModes = ['byob'] as const
  readonly userHostConfiguration = true
  readonly nativeImageInput = true
  readonly nativePlanMode = true

  nativeCapabilities(): AgentEnvironmentCapabilities {
    const generic = genericCliBridgeCapabilities(this.name)
    return {
      ...generic,
      sessions: { continue: true, list: true, messages: true },
      nativeContinuation: { atomicBoundary: true, requestIdempotency: true, admissionControl: true },
      structuredOutput: { jsonSchema: true },
      // `question` is Claude's AskUserQuestion and `plan` its ExitPlanMode; both wait on the caller like a permission.
      interactions: { kinds: ['permission', 'question', 'plan'], answerFieldTypes: ['select', 'text'], responseScopes: ['interaction'],
        secretAnswers: false, concurrentRequests: false, replay: true, responseIdempotency: true },
      workspace: { ...generic.workspace, read: true, write: true, exec: true, git: true },
    }
  }

  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal): Promise<NativeSession> {
    const mode = req.mode ?? 'byob'
    assertModeSupported(this.name, mode, this.nativeModes)
    const schema = agentOutputSchema.optional().parse(req.providerOptions?.outputSchema)
    const schemaArg = schema === undefined ? undefined : JSON.stringify(schema)
    if (schemaArg !== undefined && Buffer.byteLength(schemaArg, 'utf8') > CLAUDE_ARGV_LIMIT_BYTES)
      throw new BackendError('Claude outputSchema exceeds the native argument limit', 'not_configured')
    const userSetup = req.hostConfiguration === 'user'
    // A jail gives the runner a jail home; the user's settings, hooks and memory are not in it.
    if (userSetup && req.jailSpec)
      throw new BackendError('a Claude session with the host user\'s configuration cannot run in a jail', 'capability_denied')
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)
    const launch = this.prepareLaunch(req, session, cwd)
    let spawned: Awaited<ReturnType<Spawner>> | null = null
    try {
      const provisioned = launch.profile
      const args = this.buildArgs(req, session, mode, launch.mcp, {
        profilePrompt: provisioned, promptFile: launch.promptFile,
        retained: true,
      })
      if (schemaArg !== undefined) args.push('--json-schema', schemaArg)
      args.push(...provisioned.flags)
      const providerSessionId = session?.internalId || randomUUID()
      if (!session?.internalId) args.push('--session-id', providerSessionId)
      // Auto-memory is host state (claude.ts runRunner): off for an isolated session, the user's own for theirs.
      const env: NodeJS.ProcessEnv = { ...process.env, ...provisioned.env,
        ...(userSetup ? {} : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }) }
      const invocation = { env, args, flags: args, cwd: cwd ?? process.cwd(), model: req.model,
        executor: this.spawner.executionEnvironment }
      await admitNativeSubscription(req, invocation)
      req.subscriptionAdmission?.require()
      spawned = await this.spawner(this.bin, args, {
        ...(this.name === 'claude-code' ? { nativeStore: 'claude-code' as const } : {}),
        signal, stdio: ['pipe', 'pipe', 'pipe'], cwd, env,
        ...(req.session_id ? { sessionId: req.session_id } : {}),
        ...(req.jailSpec ? { jail: req.jailSpec } : {}),
        ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
        ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      })
      const spawnError = spawned.spawnError?.()
      if (spawnError || !spawned.child.stdin || !spawned.child.stdout)
        throw new BackendError('claude subprocess failed to start with stdin and stdout pipes', 'upstream', spawnError)
      const native = new ClaudeNativeSession(spawned, this.nativeCapabilities(), providerSessionId,
        this.defaultExecutionTimeoutMs > 0 ? Math.min(this.defaultExecutionTimeoutMs, ACK_TIMEOUT_CAP_MS) : 0,
        launch.cleanup, schema === undefined ? undefined : canonicalCandidateDigest(schema))
      return Object.assign(native, {
        // A later turn reuses this process, so it re-presents the launch that was admitted.
        async admitSubscription(admission: NonNullable<ChatRequest['subscriptionAdmission']>): Promise<void> {
          await admitNativeSubscription({ ...req, subscriptionAdmission: admission }, invocation)
          admission.require()
        },
      })
    } catch (error) {
      try {
        if (spawned) await terminateSpawned(spawned).finally(() => spawned?.release())
      } finally { launch.cleanup() }
      throw error
    }
  }
}
