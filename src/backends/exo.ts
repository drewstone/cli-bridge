/**
 * Exo on its HTTP service, through the shared `exo-serve` wire client (live-session-native.ts). A retained
 * session holds one `exo run <file> --serve` process across turns, launched as Exo's registry row says; a chat
 * turn runs one for its one message and continues the Bridge session's thread.
 *
 * Exo serves one service per state root, so each Bridge session has its own root,
 * `<EXO_HOME>/bridge-sessions/<digest of the session id>`, which keeps its thread for a later process; a turn
 * outside a session gets a root of its own, removed after it. The root holds the agent definition the
 * service runs (`exo/agent.md`, the row's `{privateRoot}/exo/agent.md`): its model (`exo/<model>` or `EXO_MODEL`), the route `EXO_MODEL_BASE_URL`, a
 * vault credential holding `EXO_MODEL_API_KEY` for the process's life, and the turn's MCP servers by URL.
 * Exo takes MCP servers by URL only, so the Bridge serves stdio servers by URL (mcp-url-relay.ts) and asks
 * on retained turns; an ordinary chat keeps its mounted tools' one-shot policy. A session's relay URLs are
 * derived from its id, so they stay the same for a later process: Exo refuses a thread whose MCP
 * destinations changed.
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ChildProcess } from 'node:child_process'
import type { AgentEnvironmentCapabilities } from '@tangle-network/agent-interface'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { WireEvent } from '@tangle-network/sdk-cli-runner/wire/types'
import { USAGE_ROWS, type UsageRow } from '@tangle-network/harness-sessions'
import type { BackendHealth, ChatDelta, ChatRequest, NativeSession, NativeSessionBackend } from './types.js'
import { BackendError } from './types.js'
import { acpNativeCapabilities, openNativeSession, type LiveNativeSession } from './live-session-native.js'
import { liveChat, rowLaunch } from './wire-backend.js'
import { McpUrlRelay } from './mcp-url-relay.js'
import type { SessionRecord } from '../sessions/store.js'
import { assertModeSupported } from '../modes.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { hostRequestJail } from '../jail/host-request.js'
import { versionHealth } from './health.js'
import { flattenMessages } from './content.js'
import { resolvePromptMessages } from './profile-prompt.js'
import { resolveMcpServers } from './profile-mcp.js'

const run = promisify(execFile)
const EXO_KEY_ENV = 'EXO_MODEL_API_KEY'
/** Host variables Exo reads, passed through the host allowlist by exact name. */
const EXO_ENV_KEYS = ['EXO_HOME', 'EXO_SECRET_BACKEND', 'EXO_MASTER_KEY_PATH', 'EXO_CONFIG_DIR']
/** Bound on every service request; a turn itself has none. */
const REQUEST_TIMEOUT_CAP_MS = 60_000
const relay = new McpUrlRelay()
const EXO_ROW = HARNESS_ROWS.exo
const EXO_LAUNCH = rowLaunch(EXO_ROW, 'exo-serve')
const EXO_USAGE: UsageRow | null = (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[EXO_ROW.events.usage] ?? null
/** How long the service has to name its listener. */
const READY_MS = 30_000

/** The service's URL, once its stdout names it (`ready: stdout-url`). */
function listening(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = ''
    const timer = setTimeout(() => { done(); reject(new Error(`exo serve did not listen within ${READY_MS} ms`)) }, READY_MS)
    const onData = (part: string): void => {
      stdout = (stdout + part).slice(-64 * 1024)
      const url = /^listening: (http:\/\/127\.0\.0\.1:\d+\/exo)\s*$/mu.exec(stdout)?.[1]
      if (url) { done(); resolve(url) }
    }
    const onErr = (part: string): void => { stderr = (stderr + part).slice(-4 * 1024) }
    const onExit = (code: number | null, signal: string | null): void => {
      done()
      reject(new Error(`exo serve exited (${signal ?? code}) before listening: ${stderr.slice(-300)}`))
    }
    const done = (): void => {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.stderr?.off('data', onErr)
      child.off('exit', onExit)
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onErr)
    child.on('exit', onExit)
  })
}

export interface ExoBackendOptions {
  bin: string
  /** Operator fallback when the caller omits `execution.timeoutMs`; zero means none. */
  timeoutMs: number
  spawner?: Spawner
  /** The operator's jail settings; a retained session resolves its own jail from them, as the chat route does. */
  jailEnv?: NodeJS.ProcessEnv
}

export class ExoBackend implements NativeSessionBackend {
  readonly name = 'exo'
  readonly toolCallSpans = true
  readonly defaultExecutionTimeoutMs: number
  readonly nativeModes = ['byob'] as const
  private readonly spawner: Spawner

  constructor(private readonly opts: ExoBackendOptions) {
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.spawner = opts.spawner ?? scopedHostSpawner
  }

  matches(model: string): boolean {
    return model === this.name || model.startsWith(`${this.name}/`)
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    return versionHealth(this.name, this.opts.bin, this.spawner, undefined, signal, { args: ['--help'], reportsVersion: false })
  }

  nativeCapabilities(): AgentEnvironmentCapabilities {
    return acpNativeCapabilities(this.name, {}, EXO_ROW, ['permission'])
  }

  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal): Promise<NativeSession> {
    // Refuses a profile prompt intent Exo cannot carry, exactly as a chat turn does.
    resolvePromptMessages(req, session, this.name)
    // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
    req.jailSpec ??= hostRequestJail(req, this.name, this.opts.jailEnv ?? process.env)
    return await this.open(req, session, true, signal)
  }

  /** One turn on its own process, continuing the Bridge session's thread when it has one. */
  async *chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    assertModeSupported(this.name, req.mode ?? 'byob', ['byob'])
    if ((req.env && Object.keys(req.env).length > 0) || req.effort || req.temperature !== undefined || req.max_tokens !== undefined
      || req.messages.some((message) => typeof message.content !== 'string' && message.content !== null)) {
      throw new BackendError(`${this.name} takes text turns, native resume, AgentProfile instructions and MCP; `
        + 'public env, reasoning and sampling overrides and attachments are not configured', 'capability_denied')
    }
    const prompt = flattenMessages(resolvePromptMessages(req, session, this.name))
    signal.throwIfAborted()
    // The run's cancel reaches the session, which cancels Exo's turn before stopping it; the spawner would only kill it.
    // The service holds the root's lock until it exits; closing the session stops it before the turn ends, so the
    // session's next turn starts a service on the same root.
    const tools = new Map<string, string>()
    const project = (event: WireEvent): ChatDelta | undefined => {
      if (event.kind === 'reasoning') return { reasoning: event.delta }
      if (event.kind !== 'tool') return
      if (event.phase === 'start') {
        tools.set(event.id, event.name)
        return { tool_calls: [{ id: event.id, name: event.name, arguments: JSON.stringify(event.input ?? {}) }] }
      }
      const name = tools.get(event.id)
      if (event.phase !== 'result' || !name) return
      tools.delete(event.id)
      const output = typeof event.output === 'string' ? event.output : JSON.stringify(event.output ?? null)
      return { tool_results: [{ id: event.id, name, ...(event.isError ? { status: 'error', error: output } : { status: 'completed', output }) }] }
    }
    yield* liveChat(await this.open(req, session, false, signal), prompt, signal, this.name, EXO_LAUNCH.kind, { project })
  }

  private async open(req: ChatRequest, session: SessionRecord | null, retained: boolean, signal?: AbortSignal): Promise<LiveNativeSession> {
    const model = this.modelOf(req.model) ?? process.env.EXO_MODEL
    const baseUrl = process.env.EXO_MODEL_BASE_URL
    if (!model || !baseUrl || !process.env[EXO_KEY_ENV]) {
      throw new BackendError(`exo needs EXO_MODEL_BASE_URL and ${EXO_KEY_ENV}, and a model: request exo/<model> or set EXO_MODEL`, 'not_configured')
    }
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? process.cwd())!
    const mcp = resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true })
    const home = process.env.EXO_HOME || join(homedir(), '.exo')
    const sessionKey = req.session_id ?? null
    await mkdir(join(home, sessionKey ? 'bridge-sessions' : 'bridge-turns'), { recursive: true, mode: 0o700 })
    const root = sessionKey
      ? join(home, 'bridge-sessions', createHash('sha256').update(sessionKey).digest('hex').slice(0, 16))
      : await mkdtemp(join(home, 'bridge-turns', 'turn-'))
    await mkdir(root, { recursive: true, mode: 0o700 })
    const env = { ...process.env, EXO_HOME: root }
    const exoCli = (args: string[]) => run(this.opts.bin, args, { cwd, env, timeout: 30_000, maxBuffer: 16 << 20 })
    const credential = `bridge-${randomBytes(8).toString('hex')}`
    let served: Awaited<ReturnType<McpUrlRelay['serve']>> | null = null
    let secret = false
    const cleanup = async (): Promise<void> => {
      await served?.close()
      if (secret) await exoCli(['vault', 'secret', 'delete', 'global', credential]).catch(() => undefined)
      if (!sessionKey) await rm(root, { recursive: true, force: true })
    }
    let spawned: Awaited<ReturnType<Spawner>> | undefined
    try {
      served = mcp && Object.keys(mcp).length > 0 ? await relay.serve(mcp, cwd, sessionKey) : null
      await exoCli(['vault', 'secret', 'create', 'global', credential, '--token-env', EXO_KEY_ENV, '--allow-origin', new URL(baseUrl).origin])
        .catch((error: { stderr?: string }) => { throw new BackendError(`exo vault secret create failed: ${String(error.stderr ?? '').slice(-300)}`, 'not_configured') })
      secret = true
      await mkdir(join(root, 'exo'), { recursive: true, mode: 0o700 })
      const file = join(root, 'exo', 'agent.md')
      // JSON strings are YAML scalars, so no value can break the front matter.
      await writeFile(file, [
        '---', 'harness: basic', 'model:', `  name: ${JSON.stringify(model)}`, `  base_url: ${JSON.stringify(baseUrl)}`, `  credential: ${credential}`,
        ...(retained ? ['permission_policy:', '  type: always_ask'] : []),
        ...(served ? ['mcp_servers:', ...Object.entries(served.urls).flatMap(([name, url]) => [
          '  - type: url', `    name: ${JSON.stringify(name)}`, `    url: ${JSON.stringify(url)}`, '    permission_policy:', `      type: ${retained ? 'always_ask' : 'always_allow'}`])] : []),
        '---', '', 'You are a coding agent working in this directory.', '',
      ].join('\n'), { mode: 0o600 })
      const args = EXO_LAUNCH.args.map((arg) => arg.replaceAll('{privateRoot}', () => root))
      spawned = await this.spawner(this.opts.bin, args, {
        ...(retained && signal ? { signal } : {}), stdio: ['ignore', 'pipe', 'pipe'], cwd, env, envPassthroughKeys: EXO_ENV_KEYS,
        ...(req.session_id ? { sessionId: req.session_id } : {}),
        ...(req.jailSpec ? { jail: req.jailSpec } : {}),
        ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
        ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
        ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
      })
    } catch (error) {
      await cleanup()
      throw error
    }
    const spawnError = spawned.spawnError?.()
    let serviceUrl: string
    try {
      if (spawnError || !spawned.child.stdout) throw spawnError ?? new Error('exo failed to start with a stdout pipe')
      serviceUrl = await listening(spawned.child)
    } catch (error) {
      const failed = spawned
      await terminateSpawned(failed).finally(() => failed.release())
      await cleanup()
      throw new BackendError(`exo serve did not start: ${error instanceof Error ? error.message : String(error)}`, 'upstream', error)
    }
    return await openNativeSession(EXO_LAUNCH, spawned, {
      name: this.name,
      capabilities: this.nativeCapabilities(),
      cwd,
      mcpServers: [],
      resumeSessionId: session?.internalId || null,
      http: { baseUrl: serviceUrl },
      ...(EXO_USAGE ? { usageRow: EXO_USAGE } : {}),
      requestTimeoutMs: this.defaultExecutionTimeoutMs > 0 ? Math.min(this.defaultExecutionTimeoutMs, REQUEST_TIMEOUT_CAP_MS) : REQUEST_TIMEOUT_CAP_MS,
      cleanup,
    }, signal)
  }

  /** The model named after the harness id (`exo/<model>`), or null for the operator's `EXO_MODEL`. */
  private modelOf(model: string): string | null {
    return model.startsWith(`${this.name}/`) ? model.slice(this.name.length + 1) || null : null
  }
}
