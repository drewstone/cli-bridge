import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, openSync, writeSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { RunSnapshot } from '../runs/types.js'
import type { NativeCaptureInput, NativeProcessTerminal } from './native-capture.js'
import type { EffectiveNativeStore } from '../jail/types.js'
import type { RunRedaction } from '../private-mcp.js'
import { isPrivateDirectory } from '../runtime/single-instance.js'
import { currentRunStops, outsideRunStops } from './run-stops.js'

/** How long a run waits for the output of a process it could not stop. */
const UNSTOPPED_OUTPUT_MS = 1_000

export type TerminalNativeCapture = (input: Pick<NativeCaptureInput, 'store' | 'nativeSessionIds' | 'processIds' | 'processes' | 'treeGone'>) => Promise<void>

interface CaptureScope {
  root?: string
  identity: Pick<RunSnapshot, 'id' | 'requestDigest' | 'provider' | 'environmentId' | 'sessionId' | 'executionId'>
  backend: string
  workspace?: string
  pending: Array<{ child: ChildProcess; done: Promise<void>; sync?: () => void; terminal?: NativeProcessTerminal }>
  failures: Error[]
  /** A process could not be stopped and still holds its output open. The run's ending says so; this is no failure of the answer. */
  leftOpen?: true
  nativeSessionIds: Set<string>
  processIds: string[]
  protectedValues: readonly string[]
  terminal?: TerminalNativeCapture
  nativeStore?: EffectiveNativeStore
  nativeStoreConflict?: boolean
}
const scopes = new AsyncLocalStorage<CaptureScope>()

function createScope(snapshot: RunSnapshot, backend: string, workspace: string | undefined, protectedValues: readonly string[],
  root?: string | null, terminal?: TerminalNativeCapture): CaptureScope {
  if (root && !isAbsolute(root)) throw new Error('BRIDGE_RAW_CAPTURE_DIR must be absolute')
  return {
    ...(root && { root: resolve(root) }), backend, workspace, protectedValues, terminal,
    identity: { id: snapshot.id, requestDigest: snapshot.requestDigest,
      provider: snapshot.provider, environmentId: snapshot.environmentId,
      sessionId: snapshot.sessionId, executionId: snapshot.executionId },
    pending: [], failures: [], nativeSessionIds: new Set(), processIds: [],
  }
}

function commitRawManifest(scope: CaptureScope, evidence?: Record<string, unknown>): void {
  if (scope.root && scope.processIds.length) {
    const name = createHash('sha256').update(JSON.stringify(scope.identity)).digest('hex') + '.json'
    const fd = openSync(join(scope.root, name), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    try {
      const bytes = Buffer.from(JSON.stringify({ ...scope.identity, backend: scope.backend,
        nativeSessionIds: [...scope.nativeSessionIds], processIds: scope.processIds,
        processStreams: scope.failures.length || scope.leftOpen ? 'incomplete' : 'captured', nativeStore: 'external', ...evidence,
        ...(scope.protectedValues.length && { redaction: 'private-mcp-secrets' }),
      }) + '\n')
      for (let offset = 0; offset < bytes.length;) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset)
        if (written <= 0) throw new Error('Raw manifest write made no progress')
        offset += written
      }
      fsyncSync(fd)
    } finally { closeSync(fd) }
  }
}

/** A retained child owns one frame stream across turns. Only its real close seals that stream. */
export function retainedProcessCapture(snapshot: RunSnapshot, backend: string, workspace: string, root: string, values: readonly string[]) {
  const scope = createScope(snapshot, backend, workspace, values, root)
  return {
    start<T>(launch: () => T): T { return scopes.run(scope, launch) },
    observe(nativeSessionId: string) {
      scope.nativeSessionIds.add(nativeSessionId)
      const [pending] = scope.pending
      const [captureId] = scope.processIds
      if (!pending || !captureId || scope.pending.length !== 1 || scope.failures.length || !pending.child.pid ||
        pending.child.exitCode !== null || pending.child.signalCode !== null || pending.terminal) return undefined
      pending.sync?.()
      return { captureId, pid: pending.child.pid, closedAt: null, exitCode: null, signal: null, observedAt: new Date().toISOString() } as const
    },
    async close(evidence: Record<string, unknown>) {
      await Promise.all(scope.pending.map(({ done }) => done))
      const processes = scope.pending.flatMap(({ terminal }) => terminal ? [terminal] : [])
      commitRawManifest(scope, { ...evidence, processes })
      if (scope.failures.length) throw new AggregateError(scope.failures, 'Retained process capture failed')
    },
  }
}

/** Bind process bytes to the durable run after any admitted credential redaction; a withheld run keeps none. */
export function withRawProcessCapture<T>(source: AsyncIterable<T>, snapshot: RunSnapshot, backend: string, workspace?: string, redaction: RunRedaction = { values: [] }, terminal?: TerminalNativeCapture, captureRoot: string | null | undefined = process.env.BRIDGE_RAW_CAPTURE_DIR): AsyncIterable<T> {
  const protectedValues = redaction.values
  const root = redaction.withheld ? undefined : captureRoot
  if (!root && !protectedValues.length && !terminal) return source
  const scope = createScope(snapshot, backend, workspace, protectedValues, root, terminal)
  return {
    async *[Symbol.asyncIterator]() {
      const iterator = scopes.run(scope, () => source[Symbol.asyncIterator]())
      const sourceErrors: unknown[] = []
      try {
        while (true) {
          const next = await scopes.run(scope, () => iterator.next())
          if (next.done) break
          if (typeof next.value === 'object' && next.value !== null) {
            const delta = next.value as { internal_session_id?: unknown; finish_reason?: unknown; effective_native_store?: EffectiveNativeStore }
            if (typeof delta.internal_session_id === 'string') scope.nativeSessionIds.add(delta.internal_session_id)
            if (delta.effective_native_store) {
              if (scope.nativeStore && JSON.stringify(scope.nativeStore) !== JSON.stringify(delta.effective_native_store)) scope.nativeStoreConflict = true
              scope.nativeStore = delta.effective_native_store
            }
            if (delta.finish_reason) {
              // The parser has declared its terminal; drain any trailing original bytes.
              for (const { child } of scope.pending) { child.stdout?.resume(); child.stderr?.resume() }
            }
          }
          yield next.value
        }
      } catch (error) {
        sourceErrors.push(error)
      } finally {
        const closing = scopes.run(scope, async () => { await iterator.return?.() })
          .catch(error => { sourceErrors.push(error) })
        // A parser may stop at a terminal message before consuming the last pipe bytes.
        for (const { child } of scope.pending) { child.stdout?.resume(); child.stderr?.resume() }
        await closing
        const stops = currentRunStops()
        const proof = await stops?.settle()
        const closed = Promise.all(scope.pending.map(({ done }) => done))
        // A process that could not be stopped may never close its output, and the run must still end.
        await (proof === 'unconfirmed' ? Promise.race([closed, delay(UNSTOPPED_OUTPUT_MS)]) : closed)
        if (scope.pending.some(({ terminal }) => !terminal)) {
          scope.leftOpen = true
          console.error(`[cli-bridge] run ${scope.identity.id}: a process could not be stopped, so its captured output is incomplete`)
        }
        // Only when the executor proved it for every process this capture holds.
        const treeGone = proof === 'emptied' && stops?.size === scope.processIds.length
        try { await scope.terminal?.({ store: scope.nativeStoreConflict ? undefined : scope.nativeStore,
          nativeSessionIds: [...scope.nativeSessionIds], processIds: scope.processIds,
          processes: scope.pending.flatMap(({ terminal }) => terminal ? [terminal] : []), ...(treeGone && { treeGone: true as const }) }) }
        catch (error) { sourceErrors.push(error) }
        try {
          commitRawManifest(scope)
        } catch (error) { sourceErrors.push(error) }
        const errors = [...sourceErrors, ...scope.failures]
        if (errors.length === 1) throw errors[0]
        if (errors.length) throw new AggregateError(errors, 'Source execution, cleanup, or original process capture failed')
      }
    },
  }
}

/** One exact-byte filter for native process streams and trusted retained-copy redaction. */
function credentialWriter(values: readonly string[], emit: (bytes: Buffer) => void) {
  const needles = [...new Set(values.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))]
    .filter(Boolean).map(value => Buffer.from(value)).sort((a, b) => b.length - a.length)
  let pending: Buffer = Buffer.alloc(0)
  return (chunk: Uint8Array, final = false) => {
    pending = Buffer.concat([pending, chunk])
    let at = 0, start = 0
    while (at < pending.length) {
      const rest = pending.subarray(at)
      // Hold only a tail that may still become a secret. A fixed-width hold kept each
      // request/response reply's newline until exit, deadlocking interactive protocols.
      if (!final && needles.some(needle => needle.length > rest.length && needle.subarray(0, rest.length).equals(rest))) break
      const match = needles.find(needle => rest.subarray(0, needle.length).equals(needle))
      if (!match) { at++; continue }
      if (at > start) emit(pending.subarray(start, at))
      emit(Buffer.from('[redacted:MCP]'))
      at += match.length
      start = at
    }
    if (at > start) emit(pending.subarray(start, at))
    pending = pending.subarray(at)
  }
}

/** Trusted in-process capability; no value crosses the port and server close revokes it. */
export function privateCopyRedactor(values: readonly string[] | (() => readonly string[])) {
  let current: readonly string[] | (() => readonly string[]) | undefined = typeof values === 'function' ? values : [...values]
  return {
    redact(bytes: Uint8Array): Uint8Array {
      if (!current) throw new Error('Private run redaction authority is closed')
      const chunks: Buffer[] = []
      credentialWriter(typeof current === 'function' ? current() : current, bytes => chunks.push(bytes))(bytes, true)
      return Buffer.concat(chunks)
    },
    close() { current = undefined },
  }
}

/** Filter before any parser or raw log observes the process's bytes, including split secrets. */
function protectChild(child: ChildProcess, values: readonly string[]): ChildProcess {
  if (!values.length) return child
  for (const stream of ['stdout', 'stderr'] as const) {
    const source = child[stream]
    if (!source) continue
    const write = credentialWriter(values, bytes => filter.push(bytes))
    const filter = new Transform({
      transform(chunk: Buffer, _encoding, callback) { write(chunk); callback() },
      flush(callback) { write(Buffer.alloc(0), true); callback() },
    })
    source.on('error', error => filter.destroy(error))
    child[stream] = source.pipe(filter)
    child.stdio[stream === 'stdout' ? 1 : 2] = filter
  }
  return child
}

function trackChild(scope: CaptureScope, child: ChildProcess, captureId: string, close: (code: number | null, signal: NodeJS.Signals | null) => void, sync?: () => void) {
  let pending: CaptureScope['pending'][number]
  const done = new Promise<void>(resolveDone => {
    child.once('close', (code, signal) => {
      pending.terminal = { captureId, pid: child.pid ?? null, exitCode: code, signal, closedAt: new Date().toISOString() }
      try { close(code, signal) } catch (error) { scope.failures.push(error instanceof Error ? error : new Error(String(error))) } finally { resolveDone() }
    })
  })
  pending = { child, done, sync }
  scope.pending.push(pending)
}

/**
 * Run `start` as no run's work: a process it spawns is not captured with the current run, and the run does not wait
 * for it to end. For a process started on a run's behalf that outlives it, such as an OpenCode server started for
 * the next turn (opencode-standby.ts).
 */
export function outsideRunCapture<T>(start: () => T): T {
  return outsideRunStops(() => scopes.exit(start))
}

/** All shared executors use this spawn seam; harness adapters do not select capture behavior. */
export function spawnCaptured(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const scope = scopes.getStore()
  if (!scope) return nodeSpawn(command, args, options)
  if (!scope.root) {
    const child = protectChild(nodeSpawn(command, args, options), scope.protectedValues)
    if (scope.terminal) { const id = randomUUID(); scope.processIds.push(id); trackChild(scope, child, id, () => {}) }
    return child
  }
  if (scope.workspace) {
    const rel = relative(resolve(scope.workspace), scope.root)
    if (!rel || (!(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel))) throw new Error('Raw capture must be outside the agent workspace')
  }
  if (options.stdio !== undefined && options.stdio !== 'pipe' && (!Array.isArray(options.stdio) || options.stdio[1] !== 'pipe' || options.stdio[2] !== 'pipe')) throw new Error('Raw capture requires piped stdout and stderr')
  if (!isPrivateDirectory(scope.root)) throw new Error('Raw capture root must be a private real directory')
  const id = randomUUID()
  scope.processIds.push(id)
  const fd = openSync(join(scope.root, id + '.frames'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
  const target = fstatSync(fd)
  if (!target.isFile() || target.nlink !== 1) { closeSync(fd); throw new Error('Raw capture requires a regular private file') }
  let sequence = 0
  let captureError: string | null = null
  let closed = false
  const append = (record: Record<string, unknown>) => {
    const bytes = Buffer.from(JSON.stringify({ processId: id, sequence: sequence++, at: new Date().toISOString(), ...record }) + '\n')
    for (let offset = 0; offset < bytes.length;) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset)
      if (written <= 0) throw new Error('Raw capture write made no progress')
      offset += written
    }
  }
  const fail = (error: unknown) => {
    const failure = error instanceof Error ? error : new Error(String(error))
    captureError ??= failure.message
    scope.failures.push(failure)
  }
  const close = (exitCode: number | null, signal: NodeJS.Signals | null, spawnError?: string) => {
    if (closed) return
    closed = true
    try {
      append({ terminal: { exitCode, signal, captureError, ...(spawnError ? { spawnError } : {}) } })
      fsyncSync(fd)
    } catch (error) { fail(error) } finally { closeSync(fd) }
  }
  let child: ChildProcess
  try {
    const binding = Buffer.from(JSON.stringify({ ...scope.identity, backend: scope.backend, executable: command }))
    append({ stream: 'protocol', base64Bytes: binding.toString('base64'), sizeBytes: binding.length,
      sha256: createHash('sha256').update(binding).digest('hex'), metadata: { kind: 'bridge-run-binding' } })
    child = protectChild(nodeSpawn(command, args, options), scope.protectedValues)
  } catch (error) {
    close(null, null, error instanceof Error ? error.message : String(error))
    throw error
  }
  for (const stream of ['stdout', 'stderr'] as const) {
    const source = child[stream]
    if (!source) { fail(new Error('Raw capture requires piped ' + stream)); continue }
    const tee = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          append({ stream, base64Bytes: chunk.toString('base64'), sizeBytes: chunk.length,
            sha256: createHash('sha256').update(chunk).digest('hex') })
          callback(null, chunk)
        } catch (error) {
          fail(error)
          callback(error instanceof Error ? error : new Error(String(error)))
          child.kill('SIGTERM')
        }
      },
    })
    // Capture before a harness parser can decode UTF-8 or discard a native frame.
    source.on('error', error => tee.destroy(error))
    tee.on('error', error => { fail(error) })
    child[stream] = source.pipe(tee)
    child.stdio[stream === 'stdout' ? 1 : 2] = tee
  }
  let spawnError: string | undefined
  child.once('error', error => { spawnError = error.message })
  trackChild(scope, child, id, (code, signal) => close(code, signal, spawnError), () => fsyncSync(fd))
  return child
}
