/**
 * OpenCode servers started before the turns they will run.
 *
 * A stateless turn through `opencode run` waits for OpenCode to start before the model hears anything: 1.7 to 2.0 s of
 * a 2.1 s turn whose model answers in 2 ms, against 36 ms for a prompt to a server that is already running (opencode
 * 1.19.6, Sandbox gate sandbox-938af1fa9f978674d38d09a52f4207f0, 2026-12-15). So when a stateless turn starts, the
 * Bridge also starts the server the next turn of the same launch would need, and that turn sends its prompt there.
 *
 * A standby is one turn's own process, started early. It has its own private config directory, plugins, MCP
 * config, output cap and environment, built from a copy of the request that asked for it; it serves one turn and
 * is stopped like any runner. Two turns never share one, and a turn whose launch differs in any field starts
 * `opencode run` as before.
 */
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest } from './types.js'
import type { OpencodeStandbySession } from './opencode-native-start.js'
import { opencodeGlobalConfigDir } from './opencode-plugin-deps.js'
import { ExecutorSaturatedError } from '../executors/types.js'
import { hasMutableProfileResources } from '../profile-resources.js'

/** Idle servers kept at once, across every launch. Each is a whole OpenCode process. */
const MAX_STANDBYS = 2
/** How long an unclaimed server is kept. */
const STANDBY_TTL_MS = Math.max(1_000, Number(process.env.OPENCODE_STANDBY_TTL_MS ?? 300_000))
/** How long a turn waits for a server that is still starting: a fresh `opencode run` takes about as long. */
const CLAIM_WAIT_MS = 5_000
/** A launch whose server failed to start is not tried again for this long. */
const FAILURE_HOLD_MS = 60_000
/** Servers that may go unclaimed in a row before only repeated launches get one. */
const UNCLAIMED_LIMIT = 3
/** Launch digests remembered for that. */
const SEEN_LAUNCHES = 64

/**
 * Off by `OPENCODE_STANDBY=off`, and while the operator keeps each run's process bytes (`BRIDGE_RAW_CAPTURE_DIR`):
 * a server started before its turn is no run's process, so only a turn's own `opencode run` is captured with it.
 */
export function opencodeStandbyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCODE_STANDBY?.trim().toLowerCase() !== 'off' && !env.BRIDGE_RAW_CAPTURE_DIR?.trim()
}

/**
 * Request fields that do not change how the runner is launched: the prompt, the response framing, and what the
 * Bridge itself fills in. Every other field is part of the launch, so a field this list does not know keeps two
 * requests apart.
 */
const NOT_LAUNCH = new Set(['messages', 'stream', 'responseFormat', 'acquireDeadlineMs', 'profile_materialization_receipt', 'jailSpec', 'childLineage', 'childTrace'])

function canonical(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined
  if (Array.isArray(value)) {
    const items = value.map((item) => canonical(item))
    return items.includes(undefined) ? undefined : `[${items.join(',')}]`
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return undefined
  const fields: string[] = []
  for (const key of Object.keys(value).sort()) {
    const field = (value as Record<string, unknown>)[key]
    if (field === undefined) continue
    const text = canonical(field)
    if (text === undefined) return undefined
    fields.push(`${JSON.stringify(key)}:${text}`)
  }
  return `{${fields.join(',')}}`
}

/**
 * The launch a stateless turn needs, as a digest, or undefined when the turn must start its own `opencode run`:
 * it continues a session, runs in a jail, or carries something issued to this one request (a trace, a lineage, an
 * admission, a credential, a run coordinate, a per-request MCP endpoint). Only a profiled turn qualifies: its
 * config is the request's own, so nothing the workspace changes after the server started can reach it.
 *
 * `outputTokenFlag` is the per-call output cap the turn's runner is started with (`opencodeOutputTokenFlag`). A
 * server's environment is fixed when it starts, so a waiting server started with another cap is another launch.
 */
export function opencodeStandbyKey(req: ChatRequest, cwd: string | undefined, hasSession: boolean,
  outputTokenFlag: number | undefined): string | undefined {
  if (hasSession || req.session_id !== undefined || !req.agent_profile || cwd === undefined) return undefined
  if (req.jailSpec || req.childLineage || req.childTrace || req.subscriptionAdmission || req.protectedModelCredential
    || req.runtimeCoordinationBearer !== undefined || req.hostConfiguration !== undefined || req.mcp !== undefined
    || req.runtime_attachments !== undefined || req.execution_id !== undefined || req.environment_id !== undefined
    || (req.execution !== undefined && req.execution.kind !== 'host')
    || req.providerOptions?.outputSchema !== undefined || mutableResources(req)) return undefined
  const launch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(req)) if (!NOT_LAUNCH.has(key)) launch[key] = value
  // Set last, so no request field of the same name stands in for either.
  launch.cwd = cwd
  launch.outputTokenFlag = outputTokenFlag ?? null
  const text = canonical(launch)
  return text === undefined ? undefined : createHash('sha256').update(text).digest('hex')
}

/**
 * A profile resource whose bytes admission fetches again for each request (a GitHub reference that is not pinned to a
 * commit): a server started earlier holds the bytes fetched then, so a later request with the same declaration could
 * run with outdated ones. Such a launch starts its own runner. A malformed profile is refused here too; admission
 * reports it.
 */
function mutableResources(req: ChatRequest): boolean {
  try {
    return hasMutableProfileResources(req.agent_profile as Parameters<typeof hasMutableProfileResources>[0])
  } catch {
    return true
  }
}

/** The request a standby is launched from: the turn's launch, with no prompt and nothing shared with the turn. */
export function opencodeStandbyRequest(req: ChatRequest): ChatRequest {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(req)) if (!NOT_LAUNCH.has(key) && value !== undefined) copy[key] = structuredClone(value)
  return { ...(copy as unknown as ChatRequest), messages: [], jailSpec: null }
}

/**
 * Request fields that never shape the server a new retained session runs on: the prompt and its framing; a stateless
 * turn's own output cap and tool choice (a session's server carries no cap plugin, and its text-only agent is always
 * ready); the session's identity and interactions; the turn's trace; and what the Bridge fills in per request.
 * A field outside this list keeps two requests apart.
 */
const NOT_SESSION_LAUNCH = new Set(['messages', 'stream', 'max_tokens', 'temperature', 'responseFormat', 'toolChoice',
  'session_id', 'interactions', 'interaction_policy', 'metadata', 'acquireDeadlineMs', 'admissionClass',
  'profile_materialization_receipt', 'jailSpec', 'childTrace'])

/**
 * The server a new retained OpenCode session needs, as a digest of everything that shapes it, or undefined when the
 * session must start its own. Two sessions a caller opens the same way (Braid opens one per task, with the same
 * workspace and profile) give the same digest, so a server started after the one can be claimed by the other. A
 * caller's stateless setup check is not such a request: Braid's sends another profile and no cwd. The digest covers the binary, the working directory, the request's profile (the config
 * directory and its contents are built from it), model, reasoning effort, mode, provider options and environment,
 * and the user's own OpenCode setup the server reads at start (`opencodeAmbientState`, checked at claim).
 *
 * Undefined for a launch that carries anything issued to one request or one session: a jail (`req.jailSpec` must
 * hold the resolved one), an admission, a credential, a run coordinate, a lineage, an MCP config or attachments, a
 * context transfer, the host user's own setup, a sandbox, or an environment or execution id. A host execution's
 * timeouts and acquire wait do not change the server, so they are not part of the digest.
 */
export function opencodeSessionLaunchKey(bin: string, req: ChatRequest, cwd: string | undefined): string | undefined {
  if (cwd === undefined || !req.agent_profile) return undefined
  if (req.jailSpec || req.childLineage || req.subscriptionAdmission || req.protectedModelCredential
    || req.runtimeCoordinationBearer !== undefined || req.hostConfiguration !== undefined || req.mcp !== undefined
    || req.runtime_attachments !== undefined || req.execution_id !== undefined || req.environment_id !== undefined
    || req.context !== undefined || mutableResources(req)
    || (req.execution !== undefined && req.execution.kind !== 'host')) return undefined
  const launch: Record<string, unknown> = { bin, cwd, mode: req.mode ?? 'byob' }
  const own = new Set(['cwd', 'mode', 'execution'])
  for (const [key, value] of Object.entries(req)) if (!NOT_SESSION_LAUNCH.has(key) && !own.has(key)) launch[key] = value
  const text = canonical(launch)
  return text === undefined ? undefined : createHash('sha256').update(text).digest('hex')
}

/** The request a new session's server is launched from: the launch alone, with no prompt and no per-request field. */
export function opencodeSessionLaunchRequest(req: ChatRequest): ChatRequest {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(req)) if (!NOT_SESSION_LAUNCH.has(key) && value !== undefined) copy[key] = structuredClone(value)
  return { ...(copy as unknown as ChatRequest), messages: [], jailSpec: null }
}

/**
 * What a running server read from the user's own OpenCode setup when it started: the global config and the stored
 * logins. A server that started before one of these changed would answer with the old one, where a fresh
 * `opencode run` reads the new; such a server is stopped, never claimed.
 */
export function opencodeAmbientState(env: NodeJS.ProcessEnv = process.env): string {
  const config = opencodeGlobalConfigDir(env)
  const data = join(env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'share'), 'opencode')
  const files = [
    ...['opencode.json', 'opencode.jsonc', 'config.json', 'AGENTS.md'].map((name) => join(config, name)),
    ...['auth.json', 'mcp-auth.json'].map((name) => join(data, name)),
  ]
  return files.map((file) => {
    try {
      const stat = statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return '-'
    }
  }).join('|')
}

interface Standby {
  readonly started: Promise<OpencodeStandbySession | undefined>
  readonly stop: AbortController
  readonly ambient: string
  readonly timer: ReturnType<typeof setTimeout>
}

export class OpencodeStandbyPool {
  private readonly standbys = new Map<string, Standby>()
  private readonly failed = new Map<string, number>()
  /** Launches seen lately, newest last. */
  private readonly seen = new Map<string, number>()
  /** Servers stopped unclaimed since the last one a turn used. */
  private unclaimed = 0

  /** Whether a server for this launch is running or starting. */
  has(key: string): boolean {
    return this.standbys.has(key)
  }

  /**
   * Start the server the next turn of this launch will use, unless one is already there or this launch failed to
   * start one a moment ago. Never throws: a server that does not start leaves the next turn on `opencode run`.
   */
  arm(key: string, start: (signal: AbortSignal) => Promise<OpencodeStandbySession>): void {
    const repeated = (this.seen.get(key) ?? 0) > Date.now() - STANDBY_TTL_MS
    this.seen.delete(key)
    this.seen.set(key, Date.now())
    if (this.seen.size > SEEN_LAUNCHES) this.seen.delete(this.seen.keys().next().value as string)
    if (this.standbys.has(key) || (this.failed.get(key) ?? 0) > Date.now()) return
    // A caller whose launches never repeat would pay one unused OpenCode start per turn: after a few went unclaimed,
    // only a launch seen before gets a server, until a turn claims one again.
    if (!repeated && this.unclaimed >= UNCLAIMED_LIMIT) return
    this.failed.delete(key)
    // The oldest launch gives way: the newest is the one most likely to come again.
    while (this.standbys.size >= MAX_STANDBYS) void this.discard(this.standbys.keys().next().value as string)
    const stop = new AbortController()
    const started = start(stop.signal).then(async (session) => {
      if (!stop.signal.aborted) return session
      await session.close().catch(() => {})
      return undefined
    }, (error: unknown) => {
      if (this.standbys.get(key)?.stop === stop) {
        this.standbys.delete(key)
        clearTimeout(timer)
        // A host with no free slot at that moment is no failure of the launch: the next request may start it.
        if (!(error instanceof ExecutorSaturatedError)) this.failed.set(key, Date.now() + FAILURE_HOLD_MS)
      }
      return undefined
    })
    const timer = setTimeout(() => { if (this.standbys.get(key)?.stop === stop) void this.discard(key) }, STANDBY_TTL_MS)
    timer.unref?.()
    this.standbys.set(key, { started, stop, ambient: opencodeAmbientState(), timer })
  }

  /**
   * The server for this launch, removed from the pool, or undefined when there is none a turn may use. A server
   * still starting is waited for: it began before this turn did.
   */
  async claim(key: string, signal: AbortSignal): Promise<OpencodeStandbySession | undefined> {
    const standby = this.standbys.get(key)
    if (!standby) return undefined
    this.standbys.delete(key)
    clearTimeout(standby.timer)
    let waiting: ReturnType<typeof setTimeout> | undefined
    const session = await Promise.race([
      standby.started,
      new Promise<undefined>((resolve) => {
        waiting = setTimeout(() => resolve(undefined), CLAIM_WAIT_MS)
        signal.addEventListener('abort', () => resolve(undefined), { once: true })
      }),
    ])
    clearTimeout(waiting)
    if (session && !session.isClosed() && !signal.aborted && standby.ambient === opencodeAmbientState()) {
      this.unclaimed = 0
      return session
    }
    void this.stop(standby)
    return undefined
  }

  /** Stop every unclaimed server. Settles once each has stopped and its files are removed. */
  async close(): Promise<void> {
    await Promise.all([...this.standbys.keys()].map(async (key) => await this.discard(key)))
  }

  private async discard(key: string): Promise<void> {
    const standby = this.standbys.get(key)
    if (!standby) return
    this.standbys.delete(key)
    clearTimeout(standby.timer)
    this.unclaimed += 1
    await this.stop(standby)
  }

  private async stop(standby: Standby): Promise<void> {
    standby.stop.abort()
    await standby.started.then(async (session) => await session?.close()).catch(() => {})
  }
}
