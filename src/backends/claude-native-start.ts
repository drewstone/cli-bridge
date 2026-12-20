import { randomUUID } from 'node:crypto'
import {
  agentOutputSchema,
  canonicalCandidateDigest,
  type AgentEnvironmentCapabilities,
} from '@tangle-network/agent-interface'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import { claudeStreamDriver } from '@tangle-network/sdk-cli-runner/wire/claude-stream'
import { CLAUDE_ARGV_LIMIT_BYTES, ClaudeBackend } from './claude.js'
import { readClaudeCommands } from './claude-commands.js'
import { openNativeSession } from './live-session-native.js'
import { rowLaunch } from './wire-backend.js'
import type { ChatRequest, NativeRunnerCommand, NativeSession, NativeSessionBackend, RetainedLaunchCapture } from './types.js'
import { retainedNativeCapture } from '../executors/retained-native-capture.js'
import { BackendError } from './types.js'
import { admitNativeSubscription } from './profile-support.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertModeSupported, type BridgeMode } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'

const ACK_TIMEOUT_CAP_MS = 30_000
const COMMANDS_TIMEOUT_MS = 15_000
/** A command list is a quick read; it does not queue long behind live sessions for a runner slot. */
const COMMANDS_SLOT_WAIT_MS = 5_000
const CLAUDE_LAUNCH = rowLaunch(HARNESS_ROWS['claude-code'], 'claude-stream')
/** The interactions the shared driver raises with a form or as a tool permission. */
const CLAUDE_INTERACTIONS = (['permission', 'question', 'plan'] as const).filter((kind) => claudeStreamDriver.serves.has(kind))

/**
 * Claude Code with one retained process per session, on its row's `claude-stream` wire through the shared driver
 * and the one live-session adapter. A retained session is interactive: every tool asks the caller
 * (`--permission-prompt-tool stdio`), and a turn that does not admit `permission` has each prompt denied.
 * One-shot `byob` keeps skipping prompts.
 */
export class ClaudeNativeBackend extends ClaudeBackend implements NativeSessionBackend {
  readonly nativeModes = ['byob'] as const
  readonly userHostConfiguration = true
  readonly nativeImageInput = true
  readonly nativeResume = true

  nativeCapabilities(): AgentEnvironmentCapabilities {
    const generic = genericCliBridgeCapabilities(this.name)
    return {
      ...generic,
      sessions: { continue: true, list: true, messages: true },
      nativeContinuation: { atomicBoundary: true, requestIdempotency: true, admissionControl: true },
      structuredOutput: { jsonSchema: true },
      // `question` is Claude's AskUserQuestion and `plan` its ExitPlanMode, where the driver raises them with a form.
      interactions: { kinds: CLAUDE_INTERACTIONS, answerFieldTypes: CLAUDE_INTERACTIONS.includes('question') ? ['select', 'text'] : ['select'], responseScopes: ['interaction'],
        secretAnswers: false, concurrentRequests: false, replay: true, responseIdempotency: true },
      workspace: { ...generic.workspace, read: true, write: true, exec: true, git: true },
    }
  }

  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal, evidence?: RetainedLaunchCapture): Promise<NativeSession> {
    const mode = req.mode ?? 'byob'
    assertModeSupported(this.name, mode, this.nativeModes)
    const schema = agentOutputSchema.optional().parse(req.providerOptions?.outputSchema)
    const schemaArg = schema === undefined ? undefined : JSON.stringify(schema)
    if (schemaArg !== undefined && Buffer.byteLength(schemaArg, 'utf8') > CLAUDE_ARGV_LIMIT_BYTES)
      throw new BackendError('Claude outputSchema exceeds the native argument limit', 'not_configured')
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)
    const launch = this.retainedLaunch(req, session, cwd, mode, schemaArg)
    let spawned: Awaited<ReturnType<Spawner>> | null = null
    let capture: ReturnType<typeof retainedNativeCapture> | undefined
    let cleaned: Promise<void> | undefined
    const cleanup = () => cleaned ??= (async () => { try { await capture?.close() } finally { launch.cleanup() } })()
    try {
      const { args, env, providerSessionId } = launch
      const invocation = { env, args, flags: args, cwd: cwd ?? process.cwd(), model: req.model,
        executor: this.spawner.executionEnvironment }
      await admitNativeSubscription(req, invocation)
      req.subscriptionAdmission?.require()
      if (evidence && req.jailSpec && cwd && !session?.internalId && this.name === 'claude-code')
        capture = retainedNativeCapture(evidence, req, cwd, 'claude-code', this.spawner, [])
      spawned = await this.spawnRetained(req, args, env, cwd, signal, capture?.spawn)
      const spawnError = spawned.spawnError?.()
      if (spawnError || !spawned.child.stdin || !spawned.child.stdout)
        throw new BackendError('claude subprocess failed to start with stdin and stdout pipes', 'upstream', spawnError)
      // The adapter owns the process from here: a failed open stops it and runs the cleanup.
      const opened = spawned
      spawned = null
      const native = await openNativeSession(CLAUDE_LAUNCH, opened, {
        name: this.name,
        capabilities: this.nativeCapabilities(),
        cwd: cwd ?? process.cwd(),
        mcpServers: [],
        // The launch names the session (`--session-id`, or `--resume`), so the driver knows its id before Claude says it.
        resumeSessionId: providerSessionId,
        requestTimeoutMs: this.defaultExecutionTimeoutMs > 0 ? Math.min(this.defaultExecutionTimeoutMs, ACK_TIMEOUT_CAP_MS) : ACK_TIMEOUT_CAP_MS,
        cleanup,
        ...(schema === undefined ? {} : { outputSchemaDigest: canonicalCandidateDigest(schema) }),
      }, signal)
      return Object.assign(native, {
        ...(capture && { captureTurn: capture.bind(native) }),
        ...(spawned.slot ? { executorSlot: spawned.slot } : {}),
        // A later turn reuses this process, so it re-presents the launch that was admitted.
        async admitSubscription(admission: NonNullable<ChatRequest['subscriptionAdmission']>): Promise<void> {
          await admitNativeSubscription({ ...req, subscriptionAdmission: admission }, invocation)
          admission.require()
        },
      })
    } catch (error) {
      try {
        if (spawned) await terminateSpawned(spawned).finally(() => spawned?.release())
      } finally { await cleanup() }
      throw error
    }
  }

  /** The command list of a short-lived runner started the way this session's runner starts; it takes no turn. */
  async nativeCommands(req: ChatRequest, signal?: AbortSignal): Promise<NativeRunnerCommand[]> {
    const mode = req.mode ?? 'byob'
    assertModeSupported(this.name, mode, this.nativeModes)
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? undefined)
    const launch = this.retainedLaunch(req, null, cwd, mode, undefined)
    let spawned: Awaited<ReturnType<Spawner>> | null = null
    try {
      spawned = await this.spawnRetained({ ...req, acquireDeadlineMs: COMMANDS_SLOT_WAIT_MS }, launch.args, launch.env, cwd, signal)
      const spawnError = spawned.spawnError?.()
      if (spawnError || !spawned.child.stdin || !spawned.child.stdout)
        throw new BackendError('claude subprocess failed to start with stdin and stdout pipes', 'upstream', spawnError)
      return await readClaudeCommands(spawned.child, COMMANDS_TIMEOUT_MS)
    } finally {
      try {
        if (spawned) await terminateSpawned(spawned).finally(() => spawned?.release())
      } finally { launch.cleanup() }
    }
  }

  /** The arguments and environment one retained runner starts with. The caller runs `cleanup` when it ends. */
  private retainedLaunch(req: ChatRequest, session: SessionRecord | null, cwd: string | undefined, mode: BridgeMode,
    schemaArg: string | undefined) {
    // A jail gives the runner a jail home; the user's settings, hooks and memory are not in it.
    if (req.hostConfiguration === 'user' && req.jailSpec)
      throw new BackendError('a Claude session with the host user\'s configuration cannot run in a jail', 'capability_denied')
    const launch = this.prepareLaunch(req, session, cwd)
    try {
      const provisioned = launch.profile
      const args = this.buildArgs(req, session, mode, launch.mcp, {
        profilePrompt: provisioned, promptFile: launch.promptFile,
        retained: true,
      })
      if (schemaArg !== undefined) args.push('--json-schema', schemaArg)
      // The row's wire reads text from partial messages (`text: 'delta'`).
      if (CLAUDE_LAUNCH.text === 'delta' && !args.includes('--include-partial-messages')) args.push('--include-partial-messages')
      args.push(...provisioned.flags)
      const providerSessionId = session?.internalId || randomUUID()
      if (!session?.internalId) args.push('--session-id', providerSessionId)
      // Auto-memory is host state (claude.ts runRunner): off for an isolated session, the user's own for theirs.
      const env: NodeJS.ProcessEnv = { ...process.env, ...provisioned.env,
        ...(req.hostConfiguration === 'user' ? {} : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }) }
      return { args, env, providerSessionId, cleanup: launch.cleanup }
    } catch (error) {
      launch.cleanup()
      throw error
    }
  }

  private async spawnRetained(req: ChatRequest, args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined, signal?: AbortSignal,
    spawn: (...args: Parameters<Spawner>) => ReturnType<Spawner> = this.spawner) {
    return await spawn(this.bin, args, {
      ...(this.name === 'claude-code' ? { nativeStore: 'claude-code' as const } : {}),
      signal, stdio: ['pipe', 'pipe', 'pipe'], cwd, env,
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
    })
  }
}
