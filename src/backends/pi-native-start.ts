import { configuredJailBackend } from '../config.js'
import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  type AgentEnvironmentCapabilities,
  nativeReasoningControl,
} from '@tangle-network/agent-interface'
import type { SessionRecord } from '../sessions/store.js'
import type { NativeSession, ChatRequest } from './types.js'
import { BackendError } from './types.js'
import { assertModeSupported } from '../modes.js'
import {
  assertPiOutputTokenRequest,
  profileExecutionIdentity,
  provisionPiProfile,
  resolveAgentProfile,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import {
  buildCanonicalMcpServers,
  materializeMcpServersForPi,
  resolveMcpServers,
} from './profile-mcp.js'
import {
  PI_JAIL_REQUIREMENT,
  parsePiModelId,
  piDirectToolSelection,
  piEnforcingJail,
  piExtensionArgs,
  piMcpAdapterAvailable,
  piToolProcessEnvironment,
  resolvePiMcpAdapterInstallPath,
} from './pi.js'
import { piInteractionExtension } from './pi-interaction.js'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import { USAGE_ROWS, type UsageRow } from '@tangle-network/harness-sessions'
import { openNativeSession } from './live-session-native.js'
import { rowLaunch } from './wire-backend.js'
import {
  ensurePiSessionFile,
  provisionPiInferenceTransport,
  type PiInferenceTransportResolver,
} from './pi-inference-transport.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { createPrivateTemporaryRoot, type PrivateTemporaryRoot } from '../runtime/private-temporary.js'
import { registerJailReadable, registerJailWritable } from '../jail/index.js'
import { resolveJailSpec } from '../jail/resolve-spec.js'
import { traceContextToChildEnv } from '../trace/ids.js'

const PI_RPC_REQUEST_TIMEOUT_CAP_MS = 30_000
const PI_ROW = HARNESS_ROWS.pi
const PI_LAUNCH = rowLaunch(PI_ROW, 'pi-rpc')
const PI_USAGE: UsageRow | null = (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[PI_ROW.events.usage] ?? null

export interface PiNativeStartOptions {
  jailEnv?: NodeJS.ProcessEnv
  bin: string
  timeoutMs: number
  spawner: Spawner
  transportResolver: PiInferenceTransportResolver
}

/** Start one retained Pi RPC process with the same credential and jail rules as one-shot Pi. */
export async function startPiNativeSession(
  options: PiNativeStartOptions,
  req: ChatRequest,
  session: SessionRecord | null,
  signal?: AbortSignal,
): Promise<NativeSession> {
  assertModeSupported(
    'pi',
    req.mode ?? 'byob',
    ['byob'],
    'pi has native tools (read/bash/edit/write); hosted-safe requires a verified --no-tools enforcement path',
  )
  if (options.spawner.executionEnvironment === undefined) {
    throw new BackendError(
      'backend pi requires an executor that declares host isolation; '
      + 'an undeclared executor cannot prove that Pi tools are separated from host credentials',
      'not_configured',
    )
  }
  if (options.spawner.executionEnvironment === 'test-double' && process.env.VITEST !== 'true') {
    throw new BackendError(
      'backend pi test-double executors are only accepted by the test runner',
      'not_configured',
    )
  }

  const runCwd = resolveSpawnerCwd(options.spawner, req.cwd ?? session?.cwd ?? undefined)
  const profile = resolveAgentProfile(req, session)
  if (options.spawner.executionEnvironment === 'host') {
    if (!req.jailSpec) {
      req.jailSpec = resolveJailSpec({
        execMode: req.execution?.kind === 'host' ? req.execution.jail?.mode : undefined,
        execRoot: req.execution?.kind === 'host' ? req.execution.jail?.root : undefined,
        execNetwork: req.execution?.kind === 'host' ? req.execution.jail?.network : undefined,
        cwd: runCwd ?? process.cwd(),
        profileTags: profile?.tags,
        env: options.jailEnv ?? process.env,
      })
    }
    if (!req.jailSpec?.readConfine || !(await piEnforcingJail(req.jailSpec.backend ?? configuredJailBackend(options.jailEnv)))) {
      throw new BackendError(PI_JAIL_REQUIREMENT, 'not_configured')
    }
    req.jailSpec.requireEnforcement = true
    req.jailSpec.authSources = []
  }

  const spec = parsePiModelId(req.model)
  if (!spec.provider || !spec.model) {
    throw new BackendError(
      'backend pi requires an explicit pi/<provider>/<model> so it can pin the isolated inference endpoint',
      'not_configured',
    )
  }

  assertPiOutputTokenRequest(req, profile)
  const requestedReasoningEffort = resolveRequestedReasoningEffort(req, session)
  const thinking = nativeReasoningControl('pi', requestedReasoningEffort)
  const executionIdentity = profileExecutionIdentity(req, session, 'pi', thinking)
  const mcpSpecs = resolveMcpServers(req, session, { backend: 'pi', privateMcpConfig: false })
  const requestedMcpNames = mcpSpecs ? Object.keys(buildCanonicalMcpServers(mcpSpecs)) : []
  const mcpAdapterPath = requestedMcpNames.length > 0 ? resolvePiMcpAdapterInstallPath() : null
  if (requestedMcpNames.length > 0 && (!piMcpAdapterAvailable() || !mcpAdapterPath)) {
    throw new BackendError(
      'backend pi cannot mount MCP servers: no loadable pi-mcp-adapter install was found '
      + `(run \`pi install npm:pi-mcp-adapter\` or set PI_CODING_AGENT_DIR to its install); `
      + `requested: ${requestedMcpNames.join(', ')}`,
      'not_configured',
    )
  }

  const providerSessionId = session?.internalId || randomUUID()
  const args: string[] = ['--mode', 'rpc', '--provider', spec.provider, '--model', spec.model]
  if (session?.internalId) args.push('--session', session.internalId)
  else args.push('--session-id', providerSessionId)
  if (thinking) args.push('--thinking', thinking)
  args.push(...piExtensionArgs(req, session, mcpAdapterPath))

  let interactionRoot: PrivateTemporaryRoot | null = null
  let mcpMounted: ReturnType<typeof materializeMcpServersForPi> = null
  let provisioned: ReturnType<typeof provisionPiProfile> = null
  let inference: Awaited<ReturnType<typeof provisionPiInferenceTransport>> | null = null
  let spawned: Awaited<ReturnType<Spawner>> | null = null
  let admittedInvocation: Parameters<NonNullable<ChatRequest['subscriptionAdmission']>['check']>[0] | undefined
  const prestartId = randomUUID()
  const phaseDurations: string[] = []
  let phase = 'interaction_root'
  let phaseStarted = performance.now()
  const advancePhase = (next: string): void => {
    phaseDurations.push(`${phase}:${Math.max(0, Math.round(performance.now() - phaseStarted))}`)
    phase = next
    phaseStarted = performance.now()
  }

  // Once: a failed open has the adapter run it, and the failure path below runs it again.
  let cleaned: Promise<void> | undefined
  const cleanupOwnedFiles = (): Promise<void> => cleaned ??= (async () => {
    const failures: unknown[] = []
    try { mcpMounted?.cleanup() } catch (error) { failures.push(error) }
    try { provisioned?.cleanup() } catch (error) { failures.push(error) }
    try { await inference?.cleanup() } catch (error) { failures.push(error) }
    try { interactionRoot?.cleanup() } catch (error) { failures.push(error) }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'pi native session file cleanup failed')
  })()

  try {
    interactionRoot = createPrivateTemporaryRoot(tmpdir(), '.cli-bridge-pi-rpc-')
    const interactionExtension = join(interactionRoot.path, 'interaction-gate.mjs')
    writeFileSync(interactionExtension, piInteractionExtension(), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    registerJailReadable(req.jailSpec, interactionExtension)
    args.push('--extension', interactionExtension)

    advancePhase('resolve_inference')
    const resolvedInference = await options.transportResolver({
      provider: spec.provider,
      model: spec.model,
    }, signal ?? new AbortController().signal, req.protectedModelCredential, prestartId, req.subscriptionAdmission ? async (invocation) => {
      await req.subscriptionAdmission!.check(invocation)
      admittedInvocation = invocation
    } : undefined)
    req.subscriptionAdmission?.require()
    if (req.subscriptionAdmission) Object.freeze(resolvedInference)
    advancePhase('provision_transport')
    inference = await provisionPiInferenceTransport(resolvedInference, {
      sessionId: req.session_id,
      ...(runCwd ? { projectDir: runCwd } : {}),
      ...(profile?.model === undefined ? {} : { modelHints: profile.model }),
    })
    advancePhase('reserve_session')
    registerJailWritable(req.jailSpec, inference.agentDir, inference.sessionDir)
    // The jail's 127.0.0.1 is not the proxy's: forward that one port in, as the one-shot path does (pi.ts).
    if (req.jailSpec) req.jailSpec.hostLoopbackPorts = [Number(new URL(inference.localBaseUrl).port)]
    args.push('--session-dir', inference.sessionDir)
    ensurePiSessionFile(
      inference.sessionDir,
      providerSessionId,
      runCwd ?? process.cwd(),
      { createIfMissing: !session?.internalId },
    )

    advancePhase('mcp')
    mcpMounted = requestedMcpNames.length > 0 ? materializeMcpServersForPi(mcpSpecs, runCwd) : null
    // The config sits in the writable workspace, readable as the one-shot path reads it; a read-only grant
    // over it would nest inside that writable grant, which Landlock cannot express.
    if (mcpMounted) args.push('--mcp-config', mcpMounted.configPath)
    advancePhase('profile')
    provisioned = provisionPiProfile(
      req,
      session,
      executionIdentity,
      {
        effectiveEndpoint: inference.requestScopedEndpoint
          ? new URL(inference.upstreamBaseUrl).origin
          : inference.upstreamBaseUrl,
        apiMode: inference.apiMode,
        transport: 'scoped-loopback',
        ...(inference.appliedMaxTotalOutputTokens === undefined
          ? {}
          : { appliedMaxTokens: inference.appliedMaxTotalOutputTokens }),
      },
    )
    if (provisioned) args.push(...provisioned.flags)

    advancePhase('spawn')
    spawned = await options.spawner(options.bin, args, {
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: runCwd,
      env: {
        ...piToolProcessEnvironment(process.env, req.env ?? {}),
        PI_CODING_AGENT_DIR: inference.agentDir,
        ...traceContextToChildEnv(req.childTrace),
        ...(provisioned?.env ?? {}),
        ...(requestedMcpNames.length > 0
          ? { MCP_DIRECT_TOOLS: piDirectToolSelection(requestedMcpNames, process.env.MCP_DIRECT_TOOLS) }
          : {}),
      },
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
    })
    const earlySpawnError = spawned.spawnError?.()
    if (earlySpawnError) throw new BackendError('pi RPC subprocess failed to start', 'upstream', earlySpawnError)
    if (!spawned.child.stdin || !spawned.child.stdout) {
      throw new BackendError('pi RPC subprocess has no stdin/stdout pipes', 'upstream')
    }
    advancePhase('construct_session')
    // The session runs on the shared pi-rpc client; the Bridge's launch above (its args, jail, inference
    // transport and profile) is the caller's part. A failed open stops the process and runs the cleanup.
    const opened = spawned
    spawned = null
    const native = await openNativeSession(PI_LAUNCH, opened, {
      name: 'pi',
      capabilities: piNativeCapabilities(),
      cwd: runCwd ?? process.cwd(),
      mcpServers: [],
      resumeSessionId: session?.internalId || null,
      ...(PI_USAGE ? { usageRow: PI_USAGE } : {}),
      requestTimeoutMs: options.timeoutMs > 0 ? Math.min(options.timeoutMs, PI_RPC_REQUEST_TIMEOUT_CAP_MS) : PI_RPC_REQUEST_TIMEOUT_CAP_MS,
      cleanup: cleanupOwnedFiles,
    }, signal)
    advancePhase('started')
    console.info(`[pi-native-prestart] id=${prestartId} outcome=ok code=none phases_ms=${phaseDurations.join(',')}`)
    return Object.assign(native, {
      async admitSubscription(admission: NonNullable<ChatRequest['subscriptionAdmission']>): Promise<void> {
        if (admittedInvocation) await admission.check(admittedInvocation)
        admission.require()
      },
    })
  } catch (error) {
    advancePhase('failed')
    console.warn(
      `[pi-native-prestart] id=${prestartId} outcome=failed code=${error instanceof BackendError ? error.code : 'other'} `
      + `phases_ms=${phaseDurations.join(',')}`,
    )
    const cleanupFailures: unknown[] = []
    try {
      if (spawned) await terminateSpawned(spawned)
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError)
    }
    try {
      await cleanupOwnedFiles()
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError)
    }
    try { spawned?.release() } catch (cleanupError) { cleanupFailures.push(cleanupError) }
    if (cleanupFailures.length > 0) throw new AggregateError([error, ...cleanupFailures], 'pi native session startup and cleanup failed')
    throw error
  }
}

const PI_NATIVE_CAPABILITIES: AgentEnvironmentCapabilities = {
  profile: {
    namedProfiles: false,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: true,
    permissions: true,
    mcp: true,
    subagents: true,
    resources: { files: false, instructions: true, tools: false, skills: true, agents: true, commands: true },
    hooks: false,
    modes: true,
    runtimeUpdate: false,
    validation: true,
    extensions: ['pi'],
  },
  streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
  retainedControl: {
    exactRunIdentity: true,
    resultIdentity: true,
    eventIdentity: true,
    cancellationIdempotency: true,
  },
  nativeContinuation: {
    atomicBoundary: true,
    requestIdempotency: true,
    admissionControl: true,
  },
  sessions: { continue: true, list: true, messages: true },
  interactions: {
    kinds: ['permission'],
    answerFieldTypes: ['select'],
    responseScopes: ['interaction'],
    secretAnswers: false,
    concurrentRequests: false,
    replay: true,
    responseIdempotency: true,
  },
  workspace: { read: true, write: true, exec: true, git: true, upload: false, download: false },
  branching: { checkpoint: false, fork: false },
  placement: true,
  usage: true,
  confidential: false,
}

export function piNativeCapabilities(): AgentEnvironmentCapabilities {
  return {
    ...PI_NATIVE_CAPABILITIES,
    profile: {
      ...PI_NATIVE_CAPABILITIES.profile,
      mcp: piMcpAdapterAvailable(),
    },
  }
}
