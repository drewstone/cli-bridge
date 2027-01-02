/**
 * Kimi Code backend — Moonshot's own coding CLI, on its one wire: ACP (`kimi acp`), from its registry row's launch,
 * through the shared ACP client (live-session-native.ts). A one-shot turn and a retained session run the same way:
 * a retained session keeps the process between turns and answers permission requests by the turn's policy, and a
 * steer interrupts the running prompt and sends the input as its next one (the row's `steer: interrupt`).
 *
 * Model id scheme: `<harness>/<model>` where `<harness>` defaults to `kimi-code` (the product name Moonshot ships
 * the CLI under) and `<model>` is what Kimi CLI accepts (e.g., `kimi-for-coding`, `k3.1-pro`); the bare harness
 * name keeps the CLI's configured default.
 *
 * What the Bridge adds to the row's launch, each measured on the `kimi acp` surface (kimi-code 2.7.2):
 *
 * - MCP servers ride `session/new` and `session/resume` (`mcpServers`, kimi converts stdio, http and sse entries
 *   itself); the ACP server does not read the project-local `.kimi-code/mcp.json`, so the Bridge's launch takes them
 *   inline where the row says `config-file`. The 2.7.2 server validates its schema strictly: `session/new` and
 *   `session/resume` always carry the cwd and the `mcpServers` list, including the empty one.
 * - The model and thinking are session config options (`model`, `thinking` on or off), set only when the caller
 *   asked; the model's own default applies otherwise.
 * - A one-shot turn's new session is put in mode `auto` (`session/set_mode`), the resting posture of a session the
 *   Bridge creates. A resumed session gets no `set_mode`: ACP couples every mode change with cancelling the
 *   session's plan, and the public surface cannot read the engine's persisted plan or permission, so a resumed turn
 *   runs under the session's own authorization. No approval is fabricated: a one-shot turn's permission request
 *   fails the turn.
 * - Slash neutrality, the one prompt hook: `session/prompt` reads a leading `/token` text block as a slash command
 *   and can end the turn without a model call, so a prompt whose first character would parse as one is sent as two
 *   text blocks, `/` and the rest — the same text, never a command.
 * - Terminal truth: ACP reports `end_turn` for many failed turns, so a one-shot turn closes the session (EOF flushes
 *   Kimi's append log) and reads the turn's outcome from Kimi's own wire record (kimi-turn-failure.ts) on a host
 *   run. A turn with no assistant text and no tool call is never an empty success; `cancelled` and `refusal` are
 *   failures; `max_tokens` keeps its partial output.
 * - Usage is in Kimi's session store (the row's `usage: session-store`): the session's totals, read with
 *   harness-sessions' Kimi reader, before and after each turn.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { nativeReasoningControl, type AgentEnvironmentCapabilities } from '@tangle-network/agent-interface'
import { kimiReader, kimiRefForFile } from '@tangle-network/harness-sessions'
import type { AcpSession } from '@tangle-network/sdk-cli-runner/wire/acp'
import type { ContentBlock, WireEvent } from '@tangle-network/sdk-cli-runner/wire/types'
import { bindKimiAcpTurn, kimiNativeHome } from './kimi-turn-failure.js'
import { kimiToolChoiceError, startKimiTextOnlySession } from './kimi-text-only.js'
import type { BackendHealth, ChatDelta, ChatRequest, NativeSession, NativeSessionBackend } from './types.js'
import { BackendError, JSON_MODE_DIRECTIVE, wantsJsonObject } from './types.js'
import { versionHealth } from './health.js'
import { assertModeSupported } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import {
  admitNativeSubscription,
  profileExecutionIdentity,
  provisionProfileWorkspace,
  resolveAgentProfile,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import { buildAcpMcpServers, resolveMcpServers } from './profile-mcp.js'
import { resolvePromptMessages } from './profile-prompt.js'
import { flattenMessages } from './content.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { hostRequestJail } from '../jail/host-request.js'
import { genericCliBridgeCapabilities } from '../sessions/retained/capabilities.js'
import {
  LIVE_TURN_SETTLED, LIVE_WIRE_EVENT, acpNativeCapabilities, openNativeSession,
  type AcpLaunch, type AcpUsage, type LiveNativeSession, type LiveUsage,
} from './live-session-native.js'

const KIMI_ROW: HarnessRow = HARNESS_ROWS['kimi-code']

/** Kimi's ACP launch: its row's, with its MCP servers in the session (see above). */
const KIMI_ACP: AcpLaunch = (() => {
  const launch = KIMI_ROW.wires.find((wire): wire is AcpLaunch => wire.kind === 'acp')
  if (!launch) throw new Error('the registry row of kimi-code has no ACP launch')
  return { ...launch, mcp: 'session' }
})()

/** Bound on every request except a prompt. */
const REQUEST_TIMEOUT_CAP_MS = 60_000

/** Mirror of kimi-code's parseSlashInput (packages/acp-server/src/slash.ts at 56145f8). */
export function parsesAsKimiSlashCommand(text: string): boolean {
  if (!text.startsWith('/')) return false
  const trimmed = text.slice(1).trim()
  if (trimmed.length === 0) return false
  const spaceIdx = trimmed.indexOf(' ')
  const name = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
  return !name.includes('/')
}

/** The prompt as ACP text blocks, split when the first byte would parse as a slash command. */
export function kimiAcpPromptBlocks(prompt: string): ContentBlock[] {
  if (parsesAsKimiSlashCommand(prompt)) return [{ type: 'text', text: '/' }, { type: 'text', text: prompt.slice(1) }]
  return [{ type: 'text', text: prompt }]
}

/**
 * A Kimi session's running token totals from Kimi's own session store, read with harness-sessions' Kimi reader:
 * `<KIMI_CODE_HOME or ~/.kimi-code>/sessions/<workspace>/<session id>/agents/main/wire.jsonl`.
 */
function kimiSessionUsage(env: NodeJS.ProcessEnv): (agentSessionId: string) => Promise<AcpUsage | undefined> {
  const sessions = join(kimiNativeHome(env), 'sessions')
  return async (agentSessionId) => {
    if (!/^[\w.-]{1,128}$/u.test(agentSessionId)) return undefined
    for (const workspace of await readdir(sessions).catch(() => [] as string[])) {
      const wire = join(sessions, workspace, agentSessionId, 'agents', 'main', 'wire.jsonl')
      const summary = await kimiReader.summarize(kimiRefForFile(wire)).catch(() => null)
      const usage = summary?.usage
      if (!usage) continue
      return {
        ...(usage.input !== null ? { inputTokens: usage.input } : {}),
        ...(usage.output !== null ? { outputTokens: usage.output } : {}),
        ...(usage.reasoning !== null ? { thoughtTokens: usage.reasoning } : {}),
        ...(usage.cacheRead !== null ? { cachedReadTokens: usage.cacheRead } : {}),
        ...(usage.cacheWrite !== null ? { cachedWriteTokens: usage.cacheWrite } : {}),
      }
    }
    return undefined
  }
}

export interface KimiBackendOptions {
  bin: string
  timeoutMs: number
  /** Harness name that claims the `<harness>/*` prefix. Default 'kimi-code'. */
  harness?: string
  /** Subprocess spawner. Defaults to host spawn; pass a docker-pooled spawner for parallel-safe execution. */
  spawner?: Spawner
  /** The Bridge's jail settings; a retained session resolves its jail from them, as the chat route does for a one-shot. */
  jailEnv?: NodeJS.ProcessEnv
}

interface KimiOpened {
  native: LiveNativeSession
  /** Kimi's own record of the turn's outcome, read after the session closed; on a host run only. */
  outcome?: (prompt: string) => Promise<Error | undefined>
}

export class KimiBackend implements NativeSessionBackend {
  readonly name: string
  readonly nativeModes = ['byob'] as const
  readonly defaultExecutionTimeoutMs: number
  private readonly prefix: string
  private readonly spawner: Spawner

  constructor(private readonly opts: KimiBackendOptions) {
    this.name = opts.harness ?? 'kimi-code'
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.prefix = `${this.name}/`
    this.spawner = opts.spawner ?? scopedHostSpawner
  }

  matches(model: string): boolean {
    const m = model.toLowerCase()
    return m === this.name || m.startsWith(this.prefix)
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    return versionHealth(this.name, this.opts.bin, this.spawner, undefined, signal)
  }

  /**
   * An ACP session's continuation and permission requests, with the profile surfaces of the provisioned workspace
   * (the profile's prompt is Kimi's project agent, `.kimi-code/agents/agent.md`).
   */
  nativeCapabilities(): AgentEnvironmentCapabilities {
    return { ...acpNativeCapabilities(this.name), profile: genericCliBridgeCapabilities(this.name).profile }
  }

  /** One retained `kimi acp` per Bridge session; its permission requests are answered by the turn's policy. */
  async startNativeSession(req: ChatRequest, session: SessionRecord | null, signal?: AbortSignal): Promise<NativeSession> {
    // The chat route resolves a one-shot's jail; a retained session starts here, so it resolves its own.
    req.jailSpec ??= hostRequestJail(req, this.name, this.opts.jailEnv ?? process.env)
    return (await this.open(req, session, { oneShot: false }, signal)).native
  }

  textOnlyToolChoice(req: ChatRequest, session: SessionRecord | null): void {
    const prompt = (resolveAgentProfile(req, session) as { prompt?: { systemPrompt?: string; appendSystemPrompt?: string } } | null)?.prompt
    if (prompt?.systemPrompt?.trim() || prompt?.appendSystemPrompt !== undefined) {
      throw kimiToolChoiceError('The selected profile carries its prompt on Kimi\'s main agent, and a text-only turn replaces that agent with its own.')
    }
    if (req.session_id || session?.internalId) {
      throw kimiToolChoiceError('Kimi fixes the main agent at session creation. Use a one-shot request to keep a coding session resumable with its own tools.')
    }
    if (this.spawner.executionEnvironment !== 'host') {
      throw kimiToolChoiceError('The native agent file is available on the local host executor.')
    }
  }

  async *chat(req: ChatRequest, session: SessionRecord | null, signal: AbortSignal): AsyncIterable<ChatDelta> {
    const textOnly = req.toolChoice === 'none'
    if (textOnly) {
      this.textOnlyToolChoice(req, session)
      const health = await this.health(signal)
      if (health.state !== 'ready' || health.version !== '2.7.2') {
        throw kimiToolChoiceError('The native empty-tool profile requires a qualified Kimi Code binary (2.7.2).')
      }
    }
    const prompt = this.buildPrompt(req, session)
    const { native, outcome } = await this.open(req, session, { oneShot: true }, signal)
    const id = native.providerSessionId()
    let closed = false
    try {
      if (id) yield { internal_session_id: id }
      const announced = new Set<string>()
      let content = false
      let tools = false
      const keepaliveMs = Math.max(10, Number(process.env.KIMI_PROGRESS_MS ?? 30_000))
      let elapsedMs = 0
      const frames = native.turn(prompt, signal)[Symbol.asyncIterator]()
      for (;;) {
        let timer: NodeJS.Timeout | undefined
        const next = await Promise.race([
          frames.next(),
          new Promise<'idle'>((resolve) => { timer = setTimeout(() => resolve('idle'), keepaliveMs); timer.unref?.() }),
        ]).finally(() => clearTimeout(timer))
        if (next === 'idle') {
          // A silently thinking turn: keep the stream alive without a fake tool call (ChatDelta.keepalive).
          elapsedMs += keepaliveMs
          yield { keepalive: { source: 'kimi', elapsedMs } }
          continue
        }
        if (next.done) break
        const frame = next.value as Record<string, unknown>
        if (frame.type === LIVE_WIRE_EVENT) {
          const event = frame.event as WireEvent
          if (event.kind === 'text' && event.delta) {
            content = true
            yield { content: event.delta }
          } else if (event.kind === 'tool' && event.input !== undefined && !announced.has(event.id)) {
            // Announce each tool call once, when its input is first known; reasoning stays off the wire.
            announced.add(event.id)
            tools = true
            yield { tool_calls: [{ id: event.id, name: event.name, arguments: typeof event.input === 'string' ? event.input : JSON.stringify(event.input) }] }
          } else if (event.kind === 'interaction') {
            // A one-shot turn has no retained interaction contract: answering would fabricate the user's approval.
            await native.respondToNativeInteraction(event.id, { cancelled: true }).catch(() => {})
            throw new BackendError('kimi acp permission requests require a retained native session; cli-bridge cannot answer this request safely',
              'capability_denied')
          }
          continue
        }
        if (frame.type !== LIVE_TURN_SETTLED) continue
        if (signal.aborted) {
          yield { finish_reason: 'error', ...(id ? { internal_session_id: id } : {}) }
          return
        }
        if (typeof frame.error === 'string') throw new BackendError(`kimi acp: ${frame.error.slice(0, 300)}`, 'upstream')
        // EOF closes Kimi's ACP client and flushes its append log; then its own record says how the turn ended.
        await native.close()
        closed = true
        const failure = await outcome?.(prompt)
        if (failure) throw failure
        if (frame.stopReason === 'cancelled') throw new BackendError('kimi acp turn was cancelled by the agent before completing', 'upstream')
        if (frame.stopReason === 'refusal') throw new BackendError('kimi acp refused the turn', 'upstream')
        if (!content && !tools) throw new BackendError('kimi acp produced no stream output', 'upstream')
        if (textOnly && tools) throw new BackendError('The Kimi provider returned a tool call during a text-only request.', 'upstream')
        const usage = chatUsage(frame.usage as LiveUsage | undefined)
        if (usage) yield { usage }
        const length = frame.stopReason === 'max_tokens'
        yield { finish_reason: length ? 'length' : tools ? 'tool_calls' : 'stop', ...(id ? { internal_session_id: id } : {}) }
        return
      }
      if (signal.aborted) {
        yield { finish_reason: 'error', ...(id ? { internal_session_id: id } : {}) }
        return
      }
      throw new BackendError('kimi acp stream ended before session/prompt completed', 'upstream')
    } catch (error) {
      // Kimi's own failure record and the Bridge's typed errors pass as they are.
      if (error instanceof BackendError || (error instanceof Error && error.name === 'BackendReportedFailureError')) throw error
      throw new BackendError(`kimi acp: ${error instanceof Error ? error.message : String(error)}`, signal.aborted ? 'aborted' : 'upstream')
    } finally {
      if (!closed) await native.close().catch(() => {})
    }
  }

  /**
   * Spawn `kimi acp` as a turn of this request runs: the same cwd, profile workspace (its prompt as Kimi's project
   * agent), environment, jail and subscription admission, then open its session through the shared client.
   */
  private async open(req: ChatRequest, session: SessionRecord | null, mode: { oneShot: boolean }, signal?: AbortSignal): Promise<KimiOpened> {
    assertModeSupported(this.name, req.mode ?? 'byob', ['byob'],
      'kimi hosted-safe requires a verified tool-disable flag path on kimi-cli')
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)
    const model = this.resolveCliModel(req.model)
    const effort = nativeReasoningControl('kimi-code', resolveRequestedReasoningEffort(req, session))
    // ACP has a switch, not a depth: `medium` is Kimi's own default, less stops its thinking, and more starts it.
    const thinking = effort === null || effort === 'medium' ? null : effort === 'off' || effort === 'low' ? 'off' : 'on'
    // The receipt names the switch as the flag it was before the contract named levels: callers compare it letter for letter.
    const applied = thinking && (thinking === 'on' ? '--thinking' : '--no-thinking')
    // Reject an unsupported profile plan before anything is written: the workspace can hold provider credentials.
    const provisioned = provisionProfileWorkspace(req, session, 'kimi-code', cwd,
      profileExecutionIdentity(req, session, 'kimi-code', applied))
    const cleanup = (): void => { provisioned.cleanup?.() }
    if (provisioned.flags.length > 0) {
      cleanup()
      throw new BackendError(`backend kimi-code cannot apply AgentProfile launch flags (${provisioned.flags.join(' ')}) on ACP: kimi acp takes no per-invocation flags`,
        'capability_denied')
    }
    const textOnly = mode.oneShot && req.toolChoice === 'none'
    const mcpServers = textOnly ? [] : buildAcpMcpServers(resolveMcpServers(req, session, { backend: this.name, privateMcpConfig: false }))
    const env = { ...process.env, ...provisioned.env, ...KIMI_ACP.env }
    const sessionCwd = cwd ?? process.cwd()
    const spawnOpts = {
      cwd,
      env,
      envPassthroughKeys: [...(KIMI_ACP.envPassthrough ?? []), ...Object.keys(KIMI_ACP.env ?? {})],
      ...(req.session_id ? { sessionId: req.session_id } : {}),
      ...(req.jailSpec ? { jail: req.jailSpec } : {}),
      ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
      ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
      ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
    }
    let spawned: Awaited<ReturnType<Spawner>>
    let resume: string | null
    try {
      await admitNativeSubscription(req, { env, args: [...KIMI_ACP.args], flags: provisioned.flags, cwd: sessionCwd, model: req.model,
        executor: this.spawner.executionEnvironment })
      // A text-only turn binds Kimi's empty-tool agent to a new session first, then continues it over ACP.
      resume = textOnly
        ? await startKimiTextOnlySession(this.opts.bin, this.spawner, spawnOpts, model, signal ?? new AbortController().signal)
        : session?.internalId || null
      // A one-shot turn's signal cancels through the agent, then stops the process; it is not the spawn's.
      spawned = await this.spawner(this.opts.bin, [...KIMI_ACP.args], {
        ...spawnOpts, stdio: ['pipe', 'pipe', 'pipe'], ...(mode.oneShot || !signal ? {} : { signal }),
      })
    } catch (error) {
      cleanup()
      throw error
    }
    const spawnError = spawned.spawnError?.()
    if (spawnError || !spawned.child.stdin || !spawned.child.stdout || !spawned.child.stderr) {
      await terminateSpawned(spawned).finally(() => { spawned.release(); cleanup() })
      throw new BackendError(`kimi acp failed to start with stdin and stdout pipes${spawnError ? `: ${spawnError.message}` : ''}`, 'upstream')
    }
    const fresh = resume === null
    const native = await openNativeSession(KIMI_ACP, spawned, {
      name: this.name,
      capabilities: this.nativeCapabilities(),
      cwd: sessionCwd,
      mcpServers,
      resumeSessionId: resume,
      setup: { config: [
        ...(model !== null ? [{ id: 'model', value: model }] : []),
        ...(thinking ? [{ id: 'thinking', value: thinking }] : []),
      ] },
      usageSource: kimiSessionUsage(env),
      promptBlocks: kimiAcpPromptBlocks,
      ...(mode.oneShot && fresh ? { afterOpen: async (live: AcpSession) => { await live.set('mode', 'auto') } } : {}),
      requestTimeoutMs: this.opts.timeoutMs > 0 ? Math.min(this.opts.timeoutMs, REQUEST_TIMEOUT_CAP_MS) : REQUEST_TIMEOUT_CAP_MS,
      cleanup,
    }, signal)
    const id = native.providerSessionId()
    const bound = mode.oneShot && id && this.spawner.executionEnvironment === 'host' && !req.jailSpec
      ? await bindKimiAcpTurn(kimiNativeHome(env), sessionCwd, id, fresh)
      : undefined
    return { native, ...(bound ? { outcome: bound } : {}) }
  }

  /**
   * The prompt text of a turn. Kimi CLI has no `--append-system-prompt` equivalent and no native json-mode flag,
   * so when the caller asks for `json_object` the directive is prepended to the user prompt. Best-effort — clients
   * should still strip markdown fences as a fallback.
   */
  buildPrompt(req: ChatRequest, session: SessionRecord | null): string {
    const flat = flattenMessages(resolvePromptMessages(req, session, 'kimi-code'))
    return wantsJsonObject(req) ? `${JSON_MODE_DIRECTIVE}\n\n${flat}` : flat
  }

  /** The session's model: every `<harness>/<model>` passes through as Kimi's config key; the bare harness keeps its default. */
  resolveCliModel(fullModel: string): string | null {
    const lower = fullModel.toLowerCase()
    if (lower === this.name) return null
    // Kimi Code's config.toml uses `<provider>/<model>` as the literal key (for example `kimi-code/kimi-for-coding`).
    // Omitting an explicit model for an alias the local config rejects would silently run the configured default.
    if (lower.startsWith(this.prefix)) return fullModel
    return null
  }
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
