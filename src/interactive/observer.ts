/**
 * The observer stream of one interactive session: canonical events read from the runner's own record.
 *
 * Nothing here looks at terminal bytes. The runner writes its session record (Claude Code's project
 * transcript, Codex's rollout, Pi's session file, OpenCode's store) and `harness-sessions` reads it;
 * this module finds that record, re-reads it when it changes and emits what is new as members of the
 * existing canonical event union. A client journals the session from this stream alone.
 *
 * "Waiting for input" is a `status` event whose detail is WAITING. Between turns it is read from the
 * record. Inside a turn it is derived: a tool call is unresolved and the terminal has been quiet.
 */

import { createHash } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RuntimeEventEnvelopeSchema, type RuntimeEventEnvelope, type StreamEvent, type ToolState } from '@tangle-network/agent-interface'
import {
  claudeCodeRefForFile,
  codexRefForFile,
  opencodeSessionsInStore,
  piRefForFile,
  readerFor,
  type HarnessSession,
  type SessionRef,
  type SessionToolCall,
} from '@tangle-network/harness-sessions'
import type { InteractiveRunner } from './launch.js'

export const WAITING = 'waiting-for-input'
const POLL_MS = 500
/** A record that reads "turn closed" must hold still this long: a runner writes a turn in several records. */
const SETTLE_MS = 1_500
/** Terminal silence that, with an unresolved tool call, means a dialog is on screen. */
const QUIET_MS = 3_000
const CONTENT_CHARS = 60_000
const RETAINED_EVENTS = 20_000
/** A record made this long before the terminal started can still be this session's (clock and write skew). */
const START_SLACK_MS = 2_000

type Phase = 'starting' | 'fresh' | 'processing' | 'dialog' | 'idle'
const PHASE_EVENT: Record<Phase, StreamEvent> = {
  starting: { type: 'status', status: 'started' },
  fresh: { type: 'status', status: 'started', detail: WAITING },
  processing: { type: 'status', status: 'processing' },
  dialog: { type: 'status', status: 'processing', detail: WAITING },
  idle: { type: 'status', status: 'completed', detail: WAITING },
}

export interface ObserverInput {
  runId: string
  runner: InteractiveRunner
  cwd: string
  startedAtMs: number
  /** Set when the runner was told which session id to use. */
  nativeSessionId?: string
  env: NodeJS.ProcessEnv
  /** When the terminal last wrote anything. */
  lastOutputAt: () => number
}

export class ObserverCursorEvicted extends Error {
  constructor(readonly earliest: number, readonly latest: number) {
    super(`observer cursor is outside the retained events ${earliest}..${latest + 1}`)
  }
}

export class SessionObserver {
  private readonly events: RuntimeEventEnvelope[] = []
  private latest = 0
  private readonly sent = new Map<string, string>()
  private readonly wakers = new Set<() => void>()
  private record: SessionRef | null = null
  private stamp = ''
  private stampChangedAt = 0
  private session: HarnessSession | null = null
  private phase: Phase | null = null
  private statusCount = 0
  private polls = 0
  private timer: NodeJS.Timeout | undefined
  private working: Promise<void> = Promise.resolve()
  private ended = false

  constructor(private readonly input: ObserverInput) {}

  start(): void {
    this.setPhase('starting')
    this.timer = setInterval(() => { this.working = this.working.then(() => this.poll()).catch(() => {}) }, POLL_MS)
    this.timer.unref()
  }

  /** Read the record one last time, then close the stream with the runner's exit. */
  async finish(exit: { exitCode?: number; exitSignal?: string; stopped: boolean }): Promise<void> {
    if (this.ended) return
    clearInterval(this.timer)
    await this.working
    await this.poll(true).catch(() => {})
    const event: StreamEvent = exit.stopped
      ? { type: 'status', status: 'cancelled', detail: 'stopped' }
      : exit.exitCode === 0
        ? { type: 'status', status: 'completed', detail: 'exited' }
        : { type: 'status', status: 'failed', detail: `exited:${exit.exitSignal ?? exit.exitCode ?? 'unknown'}` }
    this.append(`status:${this.statusCount += 1}`, event, undefined)
    this.ended = true
    this.wake()
  }

  cursors(): { earliest: number; latest: number } {
    return { earliest: this.events[0]?.sequence ?? this.latest + 1, latest: this.latest }
  }

  /** The native session id of the bound record, for the session's own status only. */
  get nativeSessionId(): string | undefined { return this.record?.nativeSessionId }

  /** Refuse a cursor outside the retained events. */
  assertCursor(since: number | undefined): void {
    const { earliest, latest } = this.cursors()
    if (since !== undefined && (since < earliest || since > latest + 1)) throw new ObserverCursorEvicted(earliest, latest)
  }

  /** Events from `since` (inclusive, default the oldest retained), then live until the runner exits. */
  async *read(since: number | undefined, signal: AbortSignal): AsyncGenerator<RuntimeEventEnvelope> {
    this.assertCursor(since)
    let next = since ?? this.cursors().earliest
    let wake: (() => void) | undefined
    const waker = (): void => wake?.()
    this.wakers.add(waker)
    signal.addEventListener('abort', waker, { once: true })
    try {
      while (!signal.aborted) {
        const first = this.events[0]?.sequence ?? this.latest + 1
        if (next < first) throw new ObserverCursorEvicted(first, this.latest)
        const event = this.events[next - first]
        if (event) {
          next += 1
          yield event
          continue
        }
        if (this.ended) return
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    } finally {
      signal.removeEventListener('abort', waker)
      this.wakers.delete(waker)
    }
  }

  private async poll(final = false): Promise<void> {
    this.polls += 1
    if (!this.record) this.record = await this.locate()
    if (this.record) {
      const stamp = await fileStamp(this.record)
      if (stamp !== this.stamp || final) {
        if (stamp !== this.stamp) this.stampChangedAt = Date.now()
        this.stamp = stamp
        try {
          this.session = await readerFor(this.input.runner).read(this.record)
          this.emitRecord(this.session, final)
        } catch {
          // A record caught between two writes; the next change re-reads it whole.
        }
      }
    }
    if (!final) this.setPhase(this.currentPhase())
  }

  private currentPhase(): Phase {
    const session = this.session
    const now = Date.now()
    const quiet = now - this.input.lastOutputAt() >= QUIET_MS
    const turns = session?.messages.some((message) => message.role === 'user' && message.actor === 'human' && !message.inherited) ?? false
    if (!session || !turns) return quiet ? 'fresh' : this.phase === 'fresh' ? 'fresh' : 'starting'
    if (session.ending.status === 'open') {
      const unresolved = session.toolCalls.some((call) => call.status === 'pending' && !call.inherited)
      return unresolved && quiet ? 'dialog' : 'processing'
    }
    // A closed turn counts once the record has held still; until then keep what was last known.
    if (now - this.stampChangedAt >= SETTLE_MS) return 'idle'
    return this.phase === 'idle' ? 'idle' : 'processing'
  }

  private setPhase(phase: Phase): void {
    if (phase === this.phase) return
    this.phase = phase
    this.append(`status:${this.statusCount += 1}`, PHASE_EVENT[phase], undefined)
  }

  private emitRecord(session: HarnessSession, final: boolean): void {
    const runner = this.input.runner
    const sessionID = boundedId(session.nativeSessionId)
    const calls = new Map(session.toolCalls.map((call) => [call.id, call]))
    const usageAfter = new Map<string, number>()
    session.modelCalls.forEach((call, index) => usageAfter.set(call.id, index))
    const usageDone = new Set<number>()
    const emitUsage = (index: number): void => {
      const call = session.modelCalls[index]
      if (!call || usageDone.has(index) || call.inherited || !call.usage) return
      usageDone.add(index)
      // Additive usage is emitted once, when the call can no longer grow.
      const settled = call.stopReason !== null || index < session.modelCalls.length - 1 || session.ending.status !== 'open' || final
      if (!settled || this.sent.has(`usage:${call.id}`)) return
      const usage = call.usage
      // A call the provider refused spent nothing; a zero would read as a measured turn.
      if (!usage.input && !usage.output && !usage.reasoning && !usage.cacheRead && !usage.cacheWrite) return
      const raw = {
        model_requests: 1,
        ...(usage.input === null ? {} : { prompt_tokens: usage.input }),
        ...(usage.output === null ? {} : { completion_tokens: usage.output }),
        ...(usage.reasoning === null ? {} : { reasoning_tokens: usage.reasoning }),
        ...(usage.cacheRead === null ? {} : { cache_read_input_tokens: usage.cacheRead }),
        ...(usage.cacheWrite === null ? {} : { cache_write_input_tokens: usage.cacheWrite }),
        estimated: false,
        cost_known: call.costUsd !== null,
      }
      this.append(`usage:${call.id}`, {
        type: 'raw',
        backend: runner,
        event: {
          type: 'usage',
          data: {
            modelRequests: 1,
            usage: raw,
            ...(call.servedModel ? { model: call.servedModel } : {}),
            ...(call.costUsd === null ? {} : { estimatedCostUsd: call.costUsd }),
          },
          ...(usage.input === null || usage.output === null ? {} : { usage: {
            inputTokens: usage.input,
            outputTokens: usage.output,
            ...(usage.reasoning === null ? {} : { reasoningTokens: usage.reasoning }),
            ...(usage.cacheRead === null ? {} : { cacheReadInputTokens: usage.cacheRead }),
            ...(usage.cacheWrite === null ? {} : { cacheCreationInputTokens: usage.cacheWrite }),
          } }),
          usageMode: 'delta',
          providerEvent: { usage: raw },
        },
      }, call.at)
    }

    for (const message of session.messages) {
      if (message.inherited) continue
      const messageID = boundedId(message.id)
      if (message.role === 'user' && message.actor === 'human') {
        const text = message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
        if (text.length > 0) {
          this.append(`user:${message.id}`, { type: 'raw', backend: runner,
            event: { type: 'user-message', messageId: messageID, text: bounded(text), ...(message.at ? { at: message.at } : {}) } }, message.at)
        }
        continue
      }
      if (message.role !== 'assistant') continue
      message.parts.forEach((part, index) => {
        const id = boundedId(`${message.id}:${index}`)
        if (part.type === 'text' && part.text.length > 0) {
          this.append(`part:${id}`, { type: 'message.part.updated', part: { id, sessionID, messageID, type: 'text', text: bounded(part.text) } }, message.at)
        } else if (part.type === 'reasoning' && !part.redacted && part.text.length > 0) {
          const reasoning = { id, sessionID, messageID, type: 'reasoning' as const, text: bounded(part.text) }
          this.append(`part:${id}`, { type: 'message.part.updated', part: reasoning }, message.at)
        } else if (part.type === 'tool-call') {
          const call = calls.get(part.toolCallId)
          if (call && !call.inherited) {
            this.append(`tool:${call.id}`, { type: 'message.part.updated', part: {
              id: boundedId(`tool:${call.id}`), sessionID, messageID, type: 'tool',
              callID: boundedId(call.id), tool: boundedId(call.name), state: toolState(call),
            } }, call.endedAt ?? call.startedAt ?? message.at)
          }
        }
      })
      if (message.modelCallId !== null) {
        const index = usageAfter.get(message.modelCallId)
        if (index !== undefined) emitUsage(index)
      }
    }
    session.modelCalls.forEach((_, index) => emitUsage(index))
    if (session.ending.status === 'error' && session.ending.error) {
      const message = bounded(session.ending.error.message).slice(0, 4_000)
      this.append(`ending:${session.ending.at ?? session.modelCalls.length}`, { type: 'warning', code: 'turn-error', message }, session.ending.at)
    }
  }

  /** Emit `event` under `key` unless this exact content already went out; a changed part is a new event. */
  private append(key: string, event: StreamEvent, occurredAt: string | null | undefined): void {
    const print = createHash('sha256').update(JSON.stringify(event)).digest('hex').slice(0, 16)
    if (this.sent.get(key) === print) return
    const update = this.sent.has(key)
    this.sent.set(key, print)
    const candidate = {
      runId: this.input.runId,
      eventId: boundedId(update ? `${key}@${print}` : key),
      sequence: this.latest + 1,
      ...(occurredAt && !Number.isNaN(Date.parse(occurredAt)) ? { occurredAt: new Date(occurredAt).toISOString() } : {}),
      receivedAt: new Date().toISOString(),
      event,
    }
    const parsed = RuntimeEventEnvelopeSchema.safeParse(candidate)
    // Only valid canonical events leave this stream; what the record held that cannot be one is named.
    const envelope = parsed.success ? parsed.data : RuntimeEventEnvelopeSchema.parse({
      ...candidate,
      event: {
        type: 'warning', code: 'observer-event-dropped',
        message: `${key}: ${parsed.error.issues[0]?.message ?? 'not a canonical event'}`.slice(0, 4_000),
      },
    })
    this.latest = envelope.sequence
    this.events.push(envelope)
    if (this.events.length > RETAINED_EVENTS) this.events.shift()
    this.wake()
  }

  private wake(): void {
    for (const waker of [...this.wakers]) waker()
  }

  /** Find this session's record without walking the user's whole store. */
  private async locate(): Promise<SessionRef | null> {
    const { runner, env, startedAtMs, nativeSessionId } = this.input
    const home = env.HOME ?? homedir()
    const cwd = await realpath(this.input.cwd).catch(() => this.input.cwd)
    const since = startedAtMs - START_SLACK_MS
    if (runner === 'claude-code') {
      if (!nativeSessionId) return null
      const projects = join(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'projects')
      const direct = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${nativeSessionId}.jsonl`)
      if (await exists(direct)) return claudeCodeRefForFile(direct)
      // The project folder name is Claude Code's to choose; look for the file by its exact name now and then.
      if (this.polls % 10 !== 0) return null
      for (const project of await recentEntries(projects, since)) {
        const path = join(project, `${nativeSessionId}.jsonl`)
        if (await exists(path)) return claudeCodeRefForFile(path)
      }
      return null
    }
    if (runner === 'opencode') {
      const store = join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'opencode', 'opencode.db')
      if (!(await exists(store))) return null
      const sessions = await opencodeSessionsInStore(store, home, { cwd, sinceMs: since }).catch(() => [])
      return oldest(sessions.filter((ref) => ref.cwd === cwd))
    }
    // These runners name their own record. Only a file born after the terminal started can be it, so
    // other sessions writing to the same store are never opened.
    if (this.polls % 4 !== 1) return null
    const candidates: string[] = []
    if (runner === 'codex') {
      const root = join(env.CODEX_HOME ?? join(home, '.codex'), 'sessions')
      for (const day of new Set([localDay(startedAtMs), localDay(Date.now())])) {
        candidates.push(...await recentEntries(join(root, day), since, { suffix: '.jsonl', born: true }))
      }
    } else {
      const root = join(env.PI_CODING_AGENT_DIR ?? join(home, '.pi', 'agent'), 'sessions')
      for (const project of await recentEntries(root, since)) {
        candidates.push(...await recentEntries(project, since, { suffix: '.jsonl', born: true }))
      }
    }
    const refs: SessionRef[] = []
    for (const path of candidates) {
      try {
        const ref = runner === 'codex' ? codexRefForFile(path) : piRefForFile(path)
        const session = await readerFor(runner).read(ref)
        const started = session.startedAt ? Date.parse(session.startedAt) : Number.NaN
        if (session.cwd === cwd && !(started < since)) refs.push({ ...ref, mtimeMs: Number.isNaN(started) ? ref.mtimeMs : started })
      } catch {
        // Not a session record yet.
      }
    }
    return oldest(refs)
  }
}

/** The first record made after the terminal started is the terminal's own. */
function oldest(refs: SessionRef[]): SessionRef | null {
  return [...refs].sort((a, b) => a.mtimeMs - b.mtimeMs)[0] ?? null
}

function toolState(call: SessionToolCall): ToolState {
  const input = toolInput(call.input)
  const start = call.startedAt ? Date.parse(call.startedAt) : Number.NaN
  const end = call.endedAt ? Date.parse(call.endedAt) : Number.NaN
  const output = bounded(call.result?.text ?? (call.result ? safeJson(call.result.output) : ''))
  if (call.status === 'pending') return { status: 'running', input, ...(Number.isNaN(start) ? {} : { time: { start } }) }
  if (call.status === 'completed') {
    return { status: 'completed', input, output, ...(Number.isNaN(start) || Number.isNaN(end) ? {} : { time: { start, end } }) }
  }
  const error = (call.status === 'interrupted' ? 'interrupted' : output || 'tool call failed').slice(0, 16_000)
  return { status: 'error', input, error, ...(output ? { output } : {}) }
}

function toolInput(value: unknown): Record<string, unknown> {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : { value: value ?? null }
  const json = safeJson(record)
  return json.length <= CONTENT_CHARS ? record : { truncated: true, preview: json.slice(0, 2_000) }
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? '' } catch { return String(value) }
}

function bounded(text: string): string {
  if (text.length <= CONTENT_CHARS) return text
  return `${text.slice(0, CONTENT_CHARS)}\n[truncated: ${text.length - CONTENT_CHARS} more characters in the runner's record]`
}

function boundedId(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length > 0 && trimmed.length <= 512) return trimmed
  return `id:${createHash('sha256').update(value).digest('hex')}`
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false)
}

/** Size and time of every file of the record: any write changes it. */
async function fileStamp(ref: SessionRef): Promise<string> {
  const files = ref.format.startsWith('opencode') ? [ref.path, `${ref.path}-wal`] : ref.files.length > 0 ? ref.files : [ref.path]
  const parts = await Promise.all(files.map((file) => stat(file).then((info) => `${info.size}:${info.mtimeMs}`, () => 'absent')))
  return parts.join('|')
}

/**
 * Entries of one directory changed since `sinceMs`, oldest first; with `born`, only those created
 * since then. One level, never a walk.
 */
async function recentEntries(directory: string, sinceMs: number, options: { suffix?: string; born?: boolean } = {}): Promise<string[]> {
  const names = await readdir(directory).catch(() => [] as string[])
  const found: Array<{ path: string; at: number }> = []
  for (const name of names) {
    if (!name.endsWith(options.suffix ?? '')) continue
    const path = join(directory, name)
    const info = await stat(path).catch(() => null)
    if (!info) continue
    // A filesystem with no creation time reports zero; the change time then decides.
    const at = options.born && info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs
    if (at >= sinceMs) found.push({ path, at })
  }
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.path)
}

/** Codex files a rollout under the local calendar day it started. */
function localDay(ms: number): string {
  const date = new Date(ms)
  const two = (value: number): string => String(value).padStart(2, '0')
  return join(String(date.getFullYear()), two(date.getMonth() + 1), two(date.getDate()))
}
