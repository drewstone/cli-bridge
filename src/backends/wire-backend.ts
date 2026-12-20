/**
 * One harness as a Bridge backend, from its registry launch: a one-shot turn and a retained session both run on
 * the harness's shared wire driver (sdk-cli-runner `wire/<kind>`) through {@link openNativeSession}. The ACP
 * agents (`wireAgentLaunch` below) are each one of these, built from their launch; what only the Bridge prepares for a launch (a credential file, a model-id alias, a usage
 * reader outside the wire) is the agent's {@link WireAgentHooks}.
 *
 * The agent answers with the model its own configuration names: the model id is the bare backend name (the
 * harness id) or its alias, and `<name>/<model>` is refused, unless the agent selects its model per session
 * (Grok): then `<name>/<model>` sets that model and the profile's reasoning effort (ACP config options,
 * or the wire's own setting on any other wire), and `<name>` or `<name>/default` keeps its configured one.
 */

import type { AgentEnvironmentCapabilities } from '@tangle-network/agent-interface'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { resolveControls, type ResolvedControls } from '@tangle-network/cli-agent-registry/harness-contracts/controls'
import { USAGE_ROWS, decodeUsage, usageState, type UsageRow } from '@tangle-network/harness-sessions'
import type { WireEvent } from '@tangle-network/sdk-cli-runner/wire/types'
import type { BackendHealth, ChatDelta, ChatMessage, ChatRequest, McpServerSpec, NativeSession, NativeSessionBackend, NativeSessionControl, NativeTurnOptions } from './types.js'
import { BackendError } from './types.js'
import {
  LIVE_TURN_SETTLED, LIVE_WIRE_EVENT, acpNativeCapabilities, openNativeSession, rowAcpLaunch, type AcpLaunch,
  type AcpSessionControls, type AcpSessionSetup, type AcpUsageSource, type LiveNativeSession, type LiveUsage, type NativeLaunch,
} from './live-session-native.js'
import type { SpawnOpts, SpawnResult, Spawner } from '../executors/types.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { hostRequestJail } from '../jail/host-request.js'
import type { SessionRecord } from '../sessions/store.js'
import { contentToText } from './content.js'
import { buildAcpMcpServers, buildSessionMcpServers, resolveMcpServers, writeMcpConfigFile } from './profile-mcp.js'
import { companionReach, startCompanion } from './wire-companion.js'
import { resolvePromptMessages } from './profile-prompt.js'
import { resolveAgentProfile, resolveRequestedReasoningEffort } from './profile-support.js'
import { versionHealth } from './health.js'
import { wireHarnesses, type WireHarnessName } from '../config.js'
import { cursorEnvironment } from '../lib/cursor-auth.js'
import { openclawConfigFile } from './openclaw-config.js'
import { publicErrorText } from './native-child.js'

/** What the Bridge itself prepares for an agent's launch, keyed by harness id; none of it is part of a launch. */
export interface WireAgentHooks {
  /** Adds the agent's credential to its environment from an owner-only file, never argv (Grok's Cursor key). */
  credentials?: (env: NodeJS.ProcessEnv) => Promise<NodeJS.ProcessEnv>
  /** Further model-id prefixes that reach this agent, such as `cursor` for Grok. */
  aliases?: string[]
  /** How a session takes the profile's model, reasoning effort and prompt where the row does not say; without it they are refused. */
  session?: AcpSessionControls
  /** The agent's own record of its token counts, for an ACP launch whose `usage` is `session-store`. */
  usageSource?: AcpUsageSource
  /** Operator variables the agent reads beyond its launch's. */
  envPassthrough?: string[]
  /**
   * For a launch whose `mcp` is `config-file`: a private copy of the agent's own configuration holding the turn's
   * MCP servers and what its companion's `reach` (port and token) requires, named by the variables it returns.
   * The session's cleanup removes it.
   */
  configFile?: (servers: Record<string, McpServerSpec> | null, reach: Record<string, string>) => AgentConfigFile
  /**
   * `session/new` `_meta` that runs a one-shot turn in the agent's own unattended mode, for an ACP agent whose
   * launch has no unattended argument (Grok's `yoloMode`). A retained session never carries it.
   */
  unattendedMeta?: Record<string, unknown>
  /** Variables the Bridge sets for a retained session only, so the agent's asks reach the session's policy (goose's `GOOSE_MODE`). */
  retainedEnv?: Record<string, string>
  /** The interaction kinds a retained session offers, where ACP's permission request alone would claim too much (goose). */
  interactions?: ReadonlyArray<'permission' | 'question' | 'plan'>
}

/**
 * The registry row's launch variables the Bridge lays over the operator's environment on its host: only those that
 * turn off the agent's own telemetry or self-update, or make it load the session's MCP servers before it answers
 * (Qwen's). A row's other launch variables are the Sandbox's box setup (Copilot's offline provider route, goose's
 * `openai` provider without its keyring, Grok's folder trust); on the Bridge the operator's environment and the
 * user's own CLI configuration and login decide those, so the Bridge does not set them. The row's native variable
 * names still pass the operator's own value.
 */
const BRIDGE_ROW_ENV: ReadonlySet<string> = new Set(['COPILOT_AUTO_UPDATE', 'DSH_TELEMETRY_MODE', 'GOOSE_TELEMETRY_OFF',
  'QWEN_CODE_LEGACY_MCP_BLOCKING'])

/**
 * Variables that grant an agent trust in a workspace's own configuration, never passed to a Bridge host agent, not
 * even from the operator's environment. The caller names the working directory, so a repository's own agent config
 * (Grok's project MCP servers, hooks and `.envrc`) would start commands there with no ask. Grok reads
 * `GROK_FOLDER_TRUST=0` as "the folder-trust gate is off", and every folder is then trusted (grok-build
 * xai-grok-permission-rules folder_trust.rs, `decide`). The Bridge withholds Gemini's equivalent the same way
 * (gemini.ts `projectSettingsTrust`).
 */
export const WITHHELD_HOST_ENV: readonly string[] = ['GROK_FOLDER_TRUST']

/** The launch variables of `launch` the Bridge applies on its host ({@link BRIDGE_ROW_ENV}). */
export function bridgeLaunchEnv(launch: NativeLaunch): Record<string, string> {
  const env = (launch as { env?: Record<string, string> }).env ?? {}
  return Object.fromEntries(Object.entries(env).filter(([key]) => BRIDGE_ROW_ENV.has(key) && !WITHHELD_HOST_ENV.includes(key)))
}

/** A private configuration the agent reads through `env`; `cleanup` removes it. */
export interface AgentConfigFile { env: Record<string, string>; cleanup: () => void }

export interface WireBackendOptions {
  /** Registry/backend name + model-id prefix: the harness id, e.g. 'hermes', 'github-copilot'. */
  name: string
  /** The Bridge's shorter key for the agent (`copilot`, `dsh`), also accepted as its model id. */
  alias?: string
  /** Binary to spawn, e.g. 'hermes'. */
  bin: string
  /**
   * How the agent starts and speaks: the registry's launch of its session wire. Its `unattendedArgs`, after its
   * `args`, start a one-shot turn, which has no interaction policy to answer a permission request: the
   * agent's own mode that runs every tool without asking.
   */
  launch: NativeLaunch
  /** The harness's registry row, where it has one: its usage decoder and the interactions it declares. */
  row?: HarnessRow
  hooks?: WireAgentHooks
  /** Operator fallback when the caller omits `execution.timeoutMs`; zero means none. */
  timeoutMs: number
  /** Subprocess spawner; defaults to the scoped host spawner. */
  spawner?: Spawner
  /** The operator's jail settings; a retained session resolves its own jail from them, as the chat route does. */
  jailEnv?: NodeJS.ProcessEnv
}

/** Bound on every request except a prompt. */
const REQUEST_TIMEOUT_CAP_MS = 60_000

/** The registry launch of `row`'s `kind` wire. */
export function rowLaunch<K extends NativeLaunch['kind']>(row: HarnessRow, kind: K): NativeLaunch & { kind: K } {
  const launch = row.wires.find((wire): wire is NativeLaunch & { kind: K } => wire.kind === kind)
  if (!launch) throw new Error(`the registry row of ${row.names.id} has no ${kind} launch`)
  return launch
}

/**
 * Where a launch takes the turn's MCP servers: inline in ACP's `session/new`, a private config file its args
 * name, the session start of a wire that opens with them (Droid's), a private copy of the agent's own configuration
 * (its hooks' `configFile`), or nowhere the Bridge can
 * reach (an ACP agent that reads only its own config file and has no such hook, and every other wire, whose
 * driver opens a session without servers).
 */
type McpRoute = { kind: 'session' } | { kind: 'start' } | { kind: 'file'; args: (path: string) => string[] } | { kind: 'agent-config' }
  | { kind: 'none' }

/** Wires whose shared client takes the turn's MCP servers and the first turn's settings when its session opens. */
const OPENS_WITH_SETTINGS: ReadonlySet<NativeLaunch['kind']> = new Set(['droid-jsonrpc'])

function mcpRoute(launch: NativeLaunch, hooks: WireAgentHooks): McpRoute {
  if (OPENS_WITH_SETTINGS.has(launch.kind)) return { kind: 'start' }
  if (launch.kind === 'acp' && launch.mcp === 'config-file' && hooks.configFile) return { kind: 'agent-config' }
  if (launch.kind !== 'acp' || launch.mcp === 'config-file') return { kind: 'none' }
  if (launch.mcp === 'session') return { kind: 'session' }
  const { configArgs } = launch.mcp
  return { kind: 'file', args: (path) => configArgs.map((arg) => arg.replaceAll('{path}', () => path)) }
}

/** A launch's args with the workspace filled in; a launch naming any other placeholder is not one the Bridge starts. */
function filledArgs(args: readonly string[], cwd: string): string[] {
  return args.map((arg) => {
    const filled = arg.replaceAll('{workspace}', () => cwd)
    if (/\{[a-zA-Z]+\}/u.test(filled)) throw new Error(`the Bridge cannot fill the launch argument ${JSON.stringify(arg)}`)
    return filled
  })
}

/** The usage row a non-ACP launch's records are read with: its harness row's `events.usage`. */
function rowUsage(row: HarnessRow | undefined): UsageRow | null {
  const key = row?.events.usage
  return key ? (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[key] ?? null : null
}

/** Render the (profile-preamble-prefixed) conversation into a single prompt string. */
function renderPrompt(messages: ChatMessage[]): string {
  if (messages.length === 1) return contentToText(messages[0]?.content ?? '')
  return messages
    .map((m) => (m.role === 'user' ? contentToText(m.content) : `[${m.role}] ${contentToText(m.content)}`))
    .join('\n\n')
}

/** A turn's usage as the chat stream reports it. */
function chatUsage(usage: LiveUsage | undefined): ChatDelta['usage'] | undefined {
  if (!usage || !Object.values(usage).some((count) => count !== undefined && count > 0)) return undefined
  const fields = {
    input_tokens: usage.input,
    output_tokens: usage.output,
    reasoning_output_tokens: usage.reasoning,
    cache_read_input_tokens: usage.cacheRead,
    cache_write_input_tokens: usage.cacheWrite,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, count]) => count !== undefined)) as ChatDelta['usage']
}

/**
 * One one-shot turn on a live session, as the chat stream: its text, usage and finish reason. An interaction is
 * refused, since a one-shot turn has no one to answer it. The session is closed when the turn ends.
 */
export async function* liveChat(native: LiveNativeSession, prompt: string, signal: AbortSignal, name: string, wire: string,
  turn?: { options?: NativeTurnOptions; inspect?: (event: WireEvent) => void }): AsyncIterable<ChatDelta> {
  try {
    const id = native.providerSessionId()
    if (id) yield { internal_session_id: id }
    for await (const frame of native.turn(prompt, signal, undefined, turn?.options)) {
      const record = frame as Record<string, unknown>
      if (record.type === LIVE_WIRE_EVENT) {
        const event = record.event as WireEvent
        turn?.inspect?.(event)
        // Reasoning, plans and tool calls stay off the OpenAI content stream.
        if (event.kind === 'text' && event.delta) yield { content: event.delta }
        else if (event.kind === 'interaction') {
          // A one-shot turn has no retained interaction contract: answering would fabricate the user's approval.
          await native.respondToNativeInteraction(event.id, { cancelled: true }).catch(() => {})
          throw new BackendError(`${name} ${event.ask} requests require a retained native session; cli-bridge cannot answer this request safely`,
            'capability_denied')
        }
      } else if (record.type === LIVE_TURN_SETTLED) {
        if (typeof record.error === 'string') {
          yield { finish_reason: 'error' }
          // The settled error is already public (LiveNativeSession redacts it); this bounds it for the chat stream.
          throw new BackendError(`${name} ${wire}: ${publicErrorText(record.error)}`, 'upstream')
        }
        const usage = chatUsage(record.usage as LiveUsage | undefined)
        if (usage) yield { usage }
        yield { finish_reason: signal.aborted ? 'error' : record.stopReason === 'max_tokens' ? 'length' : 'stop' }
        return
      }
    }
    if (signal.aborted) throw new BackendError(`${name} ${wire} turn was cancelled`, 'aborted')
  } catch (error) {
    if (error instanceof BackendError) throw error
    throw new BackendError(`${name} ${wire}: ${publicErrorText(error instanceof Error ? error.message : String(error))}`, signal.aborted ? 'aborted' : 'upstream')
  } finally {
    await native.close().catch(() => {})
  }
}

/** What a session of this backend opens with: ACP's `session/new` setup, or the wire settings it applies after opening. */
interface SessionOpening {
  setup?: AcpSessionSetup
  controls: Array<{ control: NativeSessionControl; value: string }>
}

export class WireBackend implements NativeSessionBackend {
  readonly name: string
  readonly defaultExecutionTimeoutMs: number
  readonly nativeModes = ['byob'] as const
  private readonly aliases: string[]
  private readonly bin: string
  private readonly launch: NativeLaunch
  private readonly row: HarnessRow | undefined
  private readonly env: Record<string, string>
  private readonly envPassthroughKeys: string[]
  private readonly hooks: WireAgentHooks
  private readonly controls: AcpSessionControls
  private readonly mcp: McpRoute
  private readonly spawner: Spawner
  private readonly jailEnv: NodeJS.ProcessEnv | undefined

  constructor(opts: WireBackendOptions) {
    const { launch, hooks = {} } = opts
    this.name = opts.name
    this.aliases = [this.name, opts.alias ?? opts.name, ...(hooks.aliases ?? [])]
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.bin = opts.bin
    this.launch = launch
    this.row = opts.row
    this.env = bridgeLaunchEnv(launch)
    const native = (opts.row ?? (HARNESS_ROWS as Readonly<Record<string, HarnessRow>>)[opts.name])?.env.native ?? []
    this.envPassthroughKeys = [...new Set([...(launch.envPassthrough ?? []), ...native, ...(hooks.envPassthrough ?? []),
      ...Object.keys(this.env), ...Object.keys(hooks.retainedEnv ?? {})])].filter((key) => !WITHHELD_HOST_ENV.includes(key))
    this.hooks = hooks
    this.controls = hooks.session ?? {}
    this.mcp = mcpRoute(launch, hooks)
    if (launch.kind === 'acp' && launch.usage === 'session-store' && !hooks.usageSource) {
      throw new Error(`${opts.name} reports its usage in its session store, and the Bridge has no reader for it`)
    }
    this.spawner = opts.spawner ?? scopedHostSpawner
    this.jailEnv = opts.jailEnv
  }

  matches(model: string): boolean {
    return this.aliases.some((id) => model === id || model.startsWith(`${id}/`))
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    return versionHealth(this.name, this.bin, this.spawner, undefined, signal)
  }

  nativeCapabilities(): AgentEnvironmentCapabilities {
    return acpNativeCapabilities(this.name, this.controls, this.row, this.hooks.interactions)
  }

  /** One retained agent process per Bridge session; a session that already holds the agent's session id continues it. */
  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal): Promise<NativeSession> {
    // Refuses a profile prompt intent the wire cannot carry, exactly as a one-shot turn does.
    resolvePromptMessages(req, session, this.name)
    // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
    req.jailSpec ??= hostRequestJail(req, this.name, this.jailEnv ?? process.env)
    return await this.open(req, session, [...this.launch.args], { retained: true }, signal)
  }

  async *chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    const prompt = renderPrompt(resolvePromptMessages(req, session, this.name))
    // The turn's signal cancels through the agent, then stops the process; it is not the spawn's.
    const native = await this.open(req, session, [...this.launch.args, ...(this.launch.unattendedArgs ?? [])], { retained: false })
    yield* liveChat(native, prompt, signal, this.name, this.launch.kind)
  }

  /**
   * Spawn the agent with `args` under the turn's cwd, environment and jail, after its launch's companion where it
   * has one, and open its session; the session's cleanup stops the companion and removes private files. A one-shot
   * turn (`retained: false`) runs in the agent's own unattended mode: its launch's unattended arguments, or its
   * {@link WireAgentHooks.unattendedMeta}; a retained session runs with neither, so its policy answers each ask.
   */
  private async open(req: ChatRequest, session: SessionRecord | null, args: string[], mode: { retained: boolean },
    signal?: AbortSignal): Promise<LiveNativeSession> {
    const opening = this.opening(req, session, mode.retained)
    const calls = this.startCalls(opening)
    const companion = this.launch.kind === 'acp' ? this.launch.companion : undefined
    const reach = companion ? await companionReach(companion) : {}
    const cwd = req.cwd ?? session?.cwd ?? process.cwd()
    const mcp = this.mcpLaunch(req, session, reach)
    const env = { ...await this.environment(mode.retained), ...reach, ...mcp.env }
    const opts: SpawnOpts = {
      ...(signal ? { signal } : {}), stdio: ['pipe', 'pipe', 'pipe'], cwd, env,
      envPassthroughKeys: [...this.envPassthroughKeys, ...Object.keys(reach), ...Object.keys(mcp.env)],
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
    }
    let side: SpawnResult | null = null
    const cleanup = async (): Promise<void> => {
      const started = side
      side = null
      try { if (started) await terminateSpawned(started).finally(() => started.release()) } finally { mcp.cleanup() }
    }
    const spawned = await (async () => {
      if (companion) side = await startCompanion(this.spawner, this.bin, companion, reach, opts, this.name, signal)
      return await this.spawner(this.bin, [...filledArgs(args, cwd), ...mcp.args], opts)
    })().catch(async (error: unknown) => { await cleanup(); throw error })
    const spawnError = spawned.spawnError?.()
    if (spawnError || !spawned.child.stdin || !spawned.child.stdout || !spawned.child.stderr) {
      await terminateSpawned(spawned).finally(() => { spawned.release() }).finally(cleanup)
      throw new BackendError(`${this.name} ${this.launch.kind} failed to start with stdin and stdout pipes`, 'upstream', spawnError ?? undefined)
    }
    const usageRow = this.launch.kind === 'acp' ? null : rowUsage(this.row)
    return await openNativeSession(this.launch, spawned, {
      name: this.name,
      capabilities: this.nativeCapabilities(),
      cwd,
      mcpServers: mcp.inline,
      resumeSessionId: session?.internalId || null,
      ...(calls.length > 0 ? { calls } : {}),
      ...(opening.setup ? { setup: opening.setup } : {}),
      ...(opening.controls.length > 0 ? { controls: opening.controls } : {}),
      ...(usageRow ? { usageRow } : {}),
      ...(this.hooks.usageSource ? { usageSource: this.hooks.usageSource } : {}),
      requestTimeoutMs: this.defaultExecutionTimeoutMs > 0 ? Math.min(this.defaultExecutionTimeoutMs, REQUEST_TIMEOUT_CAP_MS) : REQUEST_TIMEOUT_CAP_MS,
      cleanup: () => { void cleanup() },
    }, signal)
  }

  /**
   * Where the turn's MCP servers go: inline in `session/new` (ACP's own mount point), or, for an agent that
   * ignores those, a private config file its launch args name. The session's cleanup removes the file. A launch
   * the Bridge cannot hand servers to refuses a turn that names any, before anything starts.
   */
  private mcpLaunch(req: ChatRequest, session: SessionRecord | null, reach: Record<string, string>):
    { inline: Array<Record<string, unknown>>; args: string[]; env: Record<string, string>; cleanup: () => void } {
    const specs = resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: true })
    const none = { inline: [], args: [], env: {}, cleanup: () => {} }
    if (this.mcp.kind === 'agent-config') {
      const file = this.hooks.configFile!(specs, reach)
      return { ...none, env: file.env, cleanup: file.cleanup }
    }
    if (this.mcp.kind === 'none') {
      if (specs && Object.keys(specs).length > 0) {
        throw new BackendError(`${this.name} takes MCP servers only from its own configuration on its ${this.launch.kind} wire; `
          + 'the Bridge cannot add a turn\'s servers', 'capability_denied', undefined, { providerDispatch: 'not_started' })
      }
      return none
    }
    if (this.mcp.kind === 'session') return { ...none, inline: buildAcpMcpServers(specs) }
    if (this.mcp.kind === 'start') return { ...none, inline: buildSessionMcpServers(specs) }
    const file = writeMcpConfigFile(specs, req.session_id, { typedStdio: true })
    return { ...none, args: file ? this.mcp.args(file.configPath) : [], ...(file ? { cleanup: () => file.cleanup() } : {}) }
  }

  /**
   * The agent's environment: the operator's, the launch variables the Bridge applies, a retained session's own
   * variables, then its credential. A variable that grants workspace trust is removed ({@link WITHHELD_HOST_ENV}).
   */
  private async environment(retained: boolean): Promise<NodeJS.ProcessEnv> {
    const base: NodeJS.ProcessEnv = { ...process.env, ...this.env, ...(retained ? this.hooks.retainedEnv : {}) }
    const env = this.hooks.credentials ? await this.hooks.credentials(base) : base
    for (const key of WITHHELD_HOST_ENV) delete env[key]
    return env
  }

  /**
   * What the session opens with, for an agent with session controls. On ACP: the profile's prompt as
   * `session/new` `_meta`, then its model and reasoning effort as config options. On any other wire: the model
   * and effort as the wire's own settings once the session is open; a profile prompt it cannot carry is refused
   * by `resolvePromptMessages`. Refused before any spawn when the agent has no control for one of them.
   */
  private opening(req: ChatRequest, session: SessionRecord | null, retained: boolean): SessionOpening {
    const model = this.sessionModel(req.model)
    // Only an agent with session model control takes an effort; the others run their configured one.
    const effort = this.controls.models ? resolveRequestedReasoningEffort(req, session) : null
    if (this.launch.kind !== 'acp') {
      return { controls: [
        ...(model ? [{ control: 'model' as const, value: model }] : []),
        ...(effort ? [{ control: 'effort' as const, value: effort }] : []),
      ] }
    }
    const prompt = resolveAgentProfile(req, session)?.prompt
    const append = [prompt?.appendSystemPrompt, ...(prompt?.instructions ?? [])]
      .filter((text): text is string => typeof text === 'string' && text.trim().length > 0)
    const meta: Record<string, unknown> = { ...(retained ? {} : this.hooks.unattendedMeta) }
    if (typeof prompt?.systemPrompt === 'string' && this.controls.prompt?.replace) meta[this.controls.prompt.replace] = prompt.systemPrompt
    if (append.length > 0 && this.controls.prompt?.append) meta[this.controls.prompt.append] = append.join('\n\n')
    const config = [
      ...(model ? [{ id: 'model', value: model }] : []),
      ...(effort ? [{ id: 'reasoning_effort', value: effort }] : []),
    ]
    const hasMeta = Object.keys(meta).length > 0
    return { controls: [], ...(hasMeta || config.length > 0 ? { setup: { ...(hasMeta ? { meta } : {}), config } } : {}) }
  }

  /**
   * The model the session selects, or null for the agent's configured one. An agent without session model
   * control runs the model its own configuration names, so a named model is refused instead of being dropped
   * while the configured one answers. `<name>/default` keeps the configured model.
   */
  /**
   * The first turn's model and effort as the row resolves them for a wire that takes its settings when its session
   * opens (Droid's `initialize_session`); a control the row refuses there is refused before anything starts.
   */
  private startCalls(opening: SessionOpening): ResolvedControls['calls'] {
    if (!OPENS_WITH_SETTINGS.has(this.launch.kind) || !this.row) return []
    const value = (control: string): string | undefined => opening.controls.find((entry) => entry.control === control)?.value
    const model = value('model'), effort = value('effort')
    const resolved = resolveControls(this.row, this.launch.kind, { ...(model ? { model } : {}), ...(effort ? { effort } : {}) })
    const refused = resolved.refused[0]
    if (refused) throw new BackendError(`${this.name}: ${refused.detail}`, 'capability_denied', undefined, { providerDispatch: 'not_started' })
    return resolved.calls
  }

  private sessionModel(model: string): string | null {
    const prefix = this.aliases.find((id) => model === id || model.startsWith(`${id}/`))
    const named = prefix && model !== prefix ? model.slice(prefix.length + 1) : ''
    if (!prefix || (named && named !== 'default' && !this.controls.models)) {
      throw new BackendError(
        `backend ${this.name} runs the model ${this.name}'s own configuration names; request model "${this.name}" `
          + `instead of "${model}" and select the model in ${this.name}'s configuration`,
        'not_configured',
      )
    }
    return named && named !== 'default' ? named : null
  }
}

/**
 * The running totals a harness-sessions store usage row names (`source: 'store'`), read by the agent's session
 * id and decoded by `decodeUsage`: DeepSeek Harness's projection cache, `<DSH_HOME or ~/.dsh>/storages/...`.
 */
function storeUsageSource(row: UsageRow): AcpUsageSource {
  const store = row.store
  if (row.source !== 'store' || !store) throw new Error(`usage row ${row.wire} is not read from a session store`)
  const [home, ...rest] = store.root.split('/')
  return async (agentSessionId) => {
    if (!/^[\w.-]{1,128}$/u.test(agentSessionId)) return undefined
    const root = (store.homeEnv && process.env[store.homeEnv]?.trim()) || join(homedir(), home ?? '')
    for (const file of store.files) {
      const text = await readFile(join(root, ...rest, file.replaceAll('{id}', agentSessionId)), 'utf8').catch(() => '')
      if (!text) continue
      try {
        const { usage } = decodeUsage(row, JSON.parse(text), usageState())
        if (!usage) return undefined
        return {
          ...(usage.input !== null ? { inputTokens: usage.input } : {}),
          ...(usage.output !== null ? { outputTokens: usage.output } : {}),
          ...(usage.reasoning !== null ? { thoughtTokens: usage.reasoning } : {}),
          ...(usage.cacheRead !== null ? { cachedReadTokens: usage.cacheRead } : {}),
          ...(usage.cacheWrite !== null ? { cachedWriteTokens: usage.cacheWrite } : {}),
        }
      } catch { return undefined }
    }
    return undefined
  }
}

/**
 * hermes's launch as the Bridge measured it on 0.23.2 (`hermes acp`): it steers with its own `/steer` command,
 * whose reply is a message chunk without a `messageId` (read as the steer's receipt), and reports a prompt's
 * usage on its result. Its registry row sets `HERMES_INFERENCE_PROVIDER=openrouter` and counts usage as
 * running totals; a Bridge user's hermes answers from the provider its own `~/.hermes/config.yaml` names, which
 * that variable would override, so the Bridge keeps this launch until the row's is the agent's alone (H-hermes).
 */
const HERMES_ACP_LAUNCH: AcpLaunch = { kind: 'acp', args: ['acp'], steer: { command: '/steer' }, mcp: 'session', usage: 'prompt-result', load: 'load' }

/**
 * Each wire agent the Bridge serves (config.ts `wireHarnesses`), launched from its registry row's wire of the
 * kind its entry names.
 */
export const wireAgentLaunch = Object.fromEntries(wireHarnesses.map(([name, harness, , wire]) =>
  [name, harness === 'hermes' ? HERMES_ACP_LAUNCH
    : wire === 'acp' ? rowAcpLaunch(harness)
    : rowLaunch((HARNESS_ROWS as Readonly<Record<string, HarnessRow>>)[harness]!, wire)])) as Record<WireHarnessName, NativeLaunch>

/**
 * What only the Bridge does for an agent, keyed by backend name: Grok's Cursor key from its owner-only token
 * file, Cursor's model-id prefix and Grok's session controls; and, for a launch whose usage is in the agent's
 * session store, the reader its row's usage row names (DeepSeek Harness, `events.usage`).
 */
export const wireAgentHooks: Partial<Record<WireHarnessName, WireAgentHooks>> = {
  ...Object.fromEntries(wireHarnesses.flatMap(([name, harness]) => {
    const key = (HARNESS_ROWS as Readonly<Record<string, HarnessRow>>)[harness]?.events.usage
    const row = key ? (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[key] : undefined
    const launch = wireAgentLaunch[name]
    return launch.kind === 'acp' && launch.usage === 'session-store' && row ? [[name, { usageSource: storeUsageSource(row) }]] : []
  })),
  // Droid runs the custom models its own settings name (`~/.factory/settings.json` `customModels`), requested as
  // `factory-droids/custom:<id>`; the bare id runs Droid's default. Its home may be moved by FACTORY_HOME_OVERRIDE.
  droid: { session: { models: true }, envPassthrough: ['FACTORY_HOME_OVERRIDE'] },
  // OpenClaw's Gateway and MCP servers come from its own configuration (openclaw-config.ts).
  openclaw: { configFile: openclawConfigFile },
  grok: {
    credentials: cursorEnvironment,
    // Cursor's CLI is this agent now: a `cursor/<model>` caller reaches the same backend.
    aliases: ['cursor'],
    // Grok's row does not yet say how its ACP session takes a model, an effort or a prompt.
    session: { models: true, prompt: { replace: 'systemPromptOverride', append: 'rules' } },
    // Its row's ACP launch has no unattended argument; a one-shot turn runs as `--always-approve` did before
    // (registry 0.15.618), with the row's `permissionMode.bypass` hook (sdk-provider-cli-base grok `yoloMode: true`).
    unattendedMeta: { yoloMode: true },
  },
  goose: {
    // goose's default mode, `auto`, runs every tool without asking (its row). A retained session runs in `approve`,
    // so each tool call is asked over ACP and the session's interaction policy answers it; a one-shot turn keeps
    // the user's configured mode, as every other agent's one-shot turn runs unattended.
    retainedEnv: { GOOSE_MODE: 'approve' },
    // Its row's permission cell is missing and nothing has measured goose's asks, so a session claims none.
    interactions: [],
  },
}
