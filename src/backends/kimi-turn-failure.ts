import { createHash } from 'node:crypto'
import { constants, openSync, closeSync, readSync, fstatSync, mkdirSync, readFileSync, realpathSync, watch } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { homedir, hostname } from 'node:os'
import type { SpawnResult } from '../executors/types.js'
import type { ChatDelta } from './types.js'
import { BackendReportedFailureError } from '../runs/error-shape.js'

// Kimi Code 2.7.2 writes turn.ended to the main agent's wire. Print mode
// publishes neither that event nor its final session hint when the turn fails.
// Bind the native session by its first-party process lease, never by "latest".
const sessionLease = /^(session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.lock(?:\.tmp-(\d+)-[0-9a-f-]{36})?$/i
const maximumWireTail = 4 * 1024 * 1024
const providerMessages = new Map([
  ['provider.api_error', 'The provider rejected the request.'],
  ['provider.filtered', 'The provider blocked the response.'],
  ['provider.rate_limit', 'The provider rate limit was reached.'],
  ['provider.auth_error', 'Provider authentication failed.'],
  ['provider.connection_error', 'The connection to the provider failed.'],
  ['provider.overloaded', 'The provider is overloaded.'],
])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Moonshot agent-core-v2 _base/utils/workdir-slug.ts, encodeWorkDirKey.
function workspaceKey(cwd: string): string {
  const directory = realpathSync(cwd).replaceAll('\\', '/').replace(/\/+$/, '')
  const slug = basename(directory).toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40).replace(/^-+|-+$/g, '')
  const hash = createHash('sha256').update(directory).digest('hex').slice(0, 12)
  return `wd_${slug === '.' || slug === '..' || !slug ? 'workspace' : slug}_${hash}`
}

function belongsToChild(pid: unknown, spawned: SpawnResult): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return false
  if (spawned.child.pid === pid && spawned.child.exitCode == null && spawned.child.signalCode == null) return true
  // systemd-run can supervise a different PID. Only the *exact* scope
  // assigned by the host executor is another proof of process ownership.
  return process.platform === 'linux' && !!spawned.scope &&
    readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').some(line =>
      line.startsWith('0::/') && line.slice(3).split('/').includes(spawned.scope!))
}

function readLease(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 4096) return
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return
    return JSON.parse(bytes.toString('utf8'))
  } finally { closeSync(fd) }
}

interface WireCursor { size: number; dev: number; ino: number }

export function kimiNativeHome(env: NodeJS.ProcessEnv): string {
  return env.KIMI_CODE_HOME || join(env.HOME || homedir(), '.kimi-code')
}

function wirePath(root: string, cwd: string, id: string): string {
  return join(root, 'sessions', workspaceKey(cwd), id, 'agents', 'main', 'wire.jsonl')
}

async function readWireTail(path: string, cursor?: WireCursor): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || (cursor && (stat.dev !== cursor.dev || stat.ino !== cursor.ino || stat.size < cursor.size))) return ''
    const boundary = cursor?.size ?? 0
    const start = Math.max(boundary, stat.size - maximumWireTail)
    const bytes = Buffer.alloc(stat.size - start)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, start + offset)
      if (!bytesRead) return ''
      offset += bytesRead
    }
    if (start === boundary) return bytes.toString('utf8')
    const newline = bytes.indexOf(10)
    return newline < 0 ? '' : bytes.subarray(newline + 1).toString('utf8')
  } finally { await file.close() }
}

function providerFailure(error: unknown): BackendReportedFailureError | undefined {
  if (!record(error) || typeof error.code !== 'string') return
  const description = providerMessages.get(error.code)
  if (!description) return
  const code = record(error.details) ? error.details.statusCode : undefined
  const status = typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined
  const quota = error.code === 'provider.api_error' && error.name === 'APIProviderQuotaExhaustedError'
  return new BackendReportedFailureError(
    `Kimi: ${quota ? 'The provider subscription quota is exhausted.' : description}`,
    error.code,
    { nativeProvider: { ...(status === undefined ? {} : { status }), ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}) } },
  )
}

function isPromptTurn(event: Record<string, unknown>, prompt: string): event is Record<string, unknown> & { turnId: number } {
  return event.type === 'turn.prompt' && typeof event.turnId === 'number' && Array.isArray(event.input) && event.input.length > 0 &&
    event.input.every(part => record(part) && part.type === 'text' && typeof part.text === 'string') &&
    event.input.map(part => part.text).join('') === prompt
}

function matchTurn(wire: string, prompt: string, since: number, until: number): BackendReportedFailureError | undefined {
  let promptTurn: number | undefined
  let ending: BackendReportedFailureError | undefined
  for (const line of wire.split('\n')) {
    if (!line.trim()) continue
    const event: unknown = JSON.parse(line)
    if (!record(event) || event.agentId !== 'main' || typeof event.turnId !== 'number' ||
        typeof event.time !== 'number' || event.time < since || event.time > until) continue
    if (isPromptTurn(event, prompt)) {
      if (promptTurn !== undefined) return
      promptTurn = event.turnId
    } else if (event.type === 'turn.ended' && promptTurn === event.turnId) {
      if (ending !== undefined || event.reason !== 'failed') return
      ending = providerFailure(event.error) ?? new BackendReportedFailureError('Kimi: The native turn failed.', 'upstream')
    }
  }
  return ending
}

const tokenCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * The provider usage Kimi recorded for the bound turn: each `usage.record` its main agent wrote between that turn's
 * `turn.prompt` and its `turn.ended`, one per model call. Print mode's stream carries no usage; the wire is Kimi's
 * own receipt. A record Kimi could not split for cache reads leaves that split unknown.
 */
function turnUsage(wire: string, prompt: string, since: number, until: number): NonNullable<ChatDelta['usage']> | undefined {
  let promptTurn: number | undefined
  let calls = 0, fresh = 0, cacheRead = 0, cacheWrite = 0, output = 0, cacheReadKnown = true
  for (const line of wire.split('\n')) {
    if (!line.trim()) continue
    const event: unknown = JSON.parse(line)
    if (!record(event) || event.agentId !== 'main' || typeof event.time !== 'number' || event.time < since || event.time > until) continue
    if (isPromptTurn(event, prompt)) {
      if (promptTurn !== undefined) return
      promptTurn = event.turnId
    } else if (promptTurn !== undefined && event.type === 'usage.record') {
      const usage = event.usage
      if (!record(usage) || !tokenCount(usage.inputOther) || !tokenCount(usage.output) || !tokenCount(usage.inputCacheCreation)) return
      calls += 1
      fresh += usage.inputOther
      output += usage.output
      cacheWrite += usage.inputCacheCreation
      if (tokenCount(usage.inputCacheRead)) cacheRead += usage.inputCacheRead
      else cacheReadKnown = false
    } else if (event.type === 'turn.ended' && event.turnId === promptTurn) {
      return calls === 0 ? undefined : {
        model_requests: calls, input_tokens: fresh + cacheRead + cacheWrite, fresh_input_tokens: fresh,
        ...(cacheReadKnown ? { cache_read_input_tokens: cacheRead } : {}), cache_write_input_tokens: cacheWrite, output_tokens: output,
      }
    }
  }
}

async function readBoundWire<T>(path: string, match: (wire: string, until: number) => T | undefined, cursor?: WireCursor) {
  const until = Date.now()
  try {
    if (realpathSync(path) !== path) return
    return match(await readWireTail(path, cursor), until)
  } catch { return }
}

const readBoundFailure = (path: string, prompt: string, since: number, cursor?: WireCursor) =>
  readBoundWire(path, (wire, until) => matchTurn(wire, prompt, since, until), cursor)

// ACP supplies its session ID on its own RPC connection. Take the byte boundary
// just before session/prompt, so past failures and replayed turns cannot attest
// to this request, even on resume with an identical prompt in the same millisecond.
export async function bindKimiAcpTurn(home: string, cwd: string, sessionId: string, fresh: boolean) {
  if (!sessionLease.test(sessionId + '.lock')) return
  try {
    const path = wirePath(realpathSync(home), cwd, sessionId)
    let cursor: WireCursor | undefined
    try {
      if (realpathSync(path) !== path) return
      const stat = await lstat(path)
      if (!stat.isFile()) return
      cursor = { size: stat.size, dev: stat.dev, ino: stat.ino }
    } catch (error) {
      if (!fresh || (error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
    const since = Date.now()
    return (prompt: string) => readBoundFailure(path, prompt, since, cursor)
  } catch { return }
}

export function observeKimiPrintSession(home: string, cwd: string) {
  try {
    // A fresh Kimi home has no lease directory until Kimi's first session; create it as Kimi does, so the watch can start.
    mkdirSync(join(home, 'locks', 'sessions'), { recursive: true, mode: 0o700 })
    const root = realpathSync(home)
    const locks = join(root, 'locks', 'sessions')
    if (realpathSync(locks) !== locks) return
    let session: string | undefined
    let ambiguous = false
    let candidate: { id: string; pid: number } | undefined
    const since = Date.now()
    let spawned: SpawnResult | undefined
    const staged = new Set<string>()
    const observe = (name: string | null) => {
      if (!name || ambiguous) return
      const parts = sessionLease.exec(name)
      if (!parts) return
      // The child may publish before the executor returns. Keep only staged names
      // during admission, never lease contents. On overflow ownership is unknown.
      if (!spawned) {
        if (parts[2]) {
          if (staged.size >= 2048) ambiguous = true
          else staged.add(name)
        }
        return
      }
      const id = parts[1]!
      try {
        // Kimi stages its lease as <session>.lock.tmp-<pid>-<uuid>, then
        // hard-links it to <session>.lock. Never open another process's lease.
        if (parts[2]) {
          const pid = Number(parts[2])
          if (!belongsToChild(pid, spawned)) return
          if (candidate && candidate.id !== id) { ambiguous = true; return }
          candidate = { id, pid }
        }
        if (candidate?.id !== id) return
        const { pid } = candidate
        const holder = readLease(join(locks, id + '.lock'))
        if (!record(holder) || holder.version !== 1 || holder.hostname !== hostname() ||
            typeof holder.startedAt !== 'number' || holder.startedAt < since ||
            holder.pid !== pid || !belongsToChild(pid, spawned)) return
        session = id
      } catch { /* A lock may already be gone. Missing proof stays unknown. */ }
    }
    const watcher = watch(locks, { persistent: false }, (_event, name) => observe(name))
    watcher.on('error', () => { ambiguous = true; watcher.close() })
    return {
      bind(child: SpawnResult) {
        spawned = child
        for (const name of staged) observe(name)
        staged.clear()
      },
      close: () => watcher.close(),
      async failure(prompt: string): Promise<BackendReportedFailureError | undefined> {
        if (!session || ambiguous) return
        try { return await readBoundFailure(wirePath(root, cwd, session), prompt, since) } catch { return }
      },
      /** The completed turn's provider usage from Kimi's wire, when the lease bound its session. */
      async usage(prompt: string): Promise<NonNullable<ChatDelta['usage']> | undefined> {
        if (!session || ambiguous) return
        try { return await readBoundWire(wirePath(root, cwd, session), (wire, until) => turnUsage(wire, prompt, since, until)) } catch { return }
      },
    }
  } catch { return }
}
