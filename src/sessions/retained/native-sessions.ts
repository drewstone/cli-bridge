/**
 * Sessions a runner started itself, outside the Bridge: listing them, and checking one before a retained
 * session continues it.
 *
 * They are the host user's own conversations, read from the runner's own store through the store reader the
 * runners' transcripts already go through. Only a Bridge started with `BRIDGE_HOST_CONFIGURATION=user`, which a
 * single-user loopback Bridge alone can be, offers them.
 */
import { closeSync, openSync, readSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { claudeTypedPromptText, maybeReaderFor, readSessionInput } from '@tangle-network/harness-sessions'
import type { BackendRegistry } from '../../backends/registry.js'
import type { NativeSessionBackend } from '../../backends/types.js'
import { RetainedSessionError } from './types.js'

export interface NativeSessionRow {
  id: string
  cwd: string | null
  updated_at: string
  /** The first line of the session's first prompt. */
  title?: string
}

const TITLE_READ_BYTES = 256 * 1024
const TITLE_LIMIT = 120
const NATIVE_SESSION_ID = /^[\w.:-]{1,256}$/u
/** User-role records Codex writes itself, before the prompt the user typed (measured on Codex 0.177.4). */
const CODEX_OWN_USER_RECORD = /^(?:# AGENTS\.md instructions for |<environment_context>)/u

const canonical = async (path: string): Promise<string> => await realpath(path).catch(() => resolve(path))

/**
 * The store reader finds every Codex home of the user: other accounts' too. A session's Codex runs in one of
 * them, the one `CODEX_HOME` names or `~/.codex`, and can resume only a thread recorded there.
 */
async function resumable(harness: string, home: string): Promise<(path: string) => boolean> {
  if (harness !== 'codex') return () => true
  const root = await canonical(process.env.CODEX_HOME || join(home, '.codex'))
  return (path) => resolve(path).startsWith(root + sep)
}

/** The first line of the first prompt the user typed, from the head of the transcript only: a long session is not read whole. */
function titleOf(harness: string, path: string, nativeSessionId: string): string | undefined {
  try {
    const descriptor = openSync(path, 'r')
    let head: string
    try {
      const buffer = Buffer.alloc(TITLE_READ_BYTES)
      head = buffer.subarray(0, readSync(descriptor, buffer, 0, buffer.length, 0)).toString('utf8')
    } finally { closeSync(descriptor) }
    const session = readSessionInput(harness, { text: head.slice(0, head.lastIndexOf('\n') + 1) }, { nativeSessionId }, { corruption: 'recover' })
    for (const message of session.messages) {
      if (message.role !== 'user') continue
      const recorded = message.parts.find((part): part is { type: 'text'; text: string } => part.type === 'text')?.text
      if (harness === 'codex' && recorded !== undefined && CODEX_OWN_USER_RECORD.test(recorded)) continue
      // Claude Code records a command the user typed inside tags; the title is what they typed.
      const text = recorded !== undefined && harness === 'claude-code' ? claudeTypedPromptText(recorded) : recorded
      const line = text?.split('\n').map((part) => part.trim()).find((part) => part.length > 0)
      if (line) return line.slice(0, TITLE_LIMIT)
    }
  } catch {
    // A transcript the reader cannot parse still lists, without a title.
  }
  return undefined
}

/** The runner's own top-level sessions under `cwd`, newest first. Null when this runner's store has no reader. */
async function listNativeSessions(harness: string, cwd: string, limit: number, home = homedir()): Promise<NativeSessionRow[] | null> {
  const reader = maybeReaderFor(harness)
  if (!reader) return null
  const inStore = await resumable(reader.harness, home)
  const refs = (await reader.locate(home, { cwd: await canonical(cwd) }))
    .filter((ref) => ref.parentNativeSessionId === null && inStore(ref.path))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, limit)
  return refs.map((ref) => {
    const title = titleOf(reader.harness, ref.path, ref.nativeSessionId)
    return { id: ref.nativeSessionId, cwd: ref.cwd, updated_at: new Date(ref.mtimeMs).toISOString(), ...(title ? { title } : {}) }
  })
}

/**
 * Whether the runner's store holds this session for exactly this working directory. A runner resumes a session
 * only from the directory it was started in, so a session of another directory is not one this session can continue.
 */
async function hasNativeSession(harness: string, cwd: string, id: string, home = homedir()): Promise<boolean | null> {
  const reader = maybeReaderFor(harness)
  if (!reader) return null
  const wanted = await canonical(cwd)
  const inStore = await resumable(reader.harness, home)
  for (const ref of await reader.locate(home, { cwd: wanted, nativeSessionId: id })) {
    if (ref.nativeSessionId === id && ref.parentNativeSessionId === null && inStore(ref.path)
      && ref.cwd !== null && await canonical(ref.cwd) === wanted) return true
  }
  return false
}

/**
 * The native session a new retained session asks to continue with `provider_options.nativeSessionId`, checked
 * before the session exists; undefined when it asks for none. The first turn then resumes that session.
 */
export async function admitNativeResume(input: {
  backend: Pick<NativeSessionBackend, 'name' | 'nativeResume'>
  providerOptions: Record<string, unknown> | undefined
  hostConfiguration: 'isolated' | 'user'
  cwd: string | undefined
}): Promise<string | undefined> {
  const id = input.providerOptions?.nativeSessionId
  if (id === undefined) return undefined
  if (typeof id !== 'string' || !NATIVE_SESSION_ID.test(id))
    throw new RetainedSessionError('provider_options.nativeSessionId must be the runner\'s own session id', 400, 'invalid_request_error')
  if (input.hostConfiguration !== 'user')
    throw new RetainedSessionError('continuing a session the runner started needs host_configuration "user": it is the host user\'s own conversation', 403, 'capability_denied')
  if (input.backend.nativeResume !== true)
    throw new RetainedSessionError(`backend ${JSON.stringify(input.backend.name)} cannot continue a session its runner started`, 501, 'capability_denied')
  if (!input.cwd)
    throw new RetainedSessionError('continuing a session the runner started needs the cwd it was started in', 400, 'invalid_request_error')
  if (await hasNativeSession(input.backend.name, input.cwd, id) === false)
    throw new RetainedSessionError(`the runner has no session ${JSON.stringify(id)} for this working directory`, 404, 'not_found_error')
  return id
}

/** `GET /v1/native-sessions`: the sessions the model's runner started itself under `cwd`, newest first. */
export async function nativeSessionsFor(input: {
  registry: BackendRegistry
  hostConfiguration: 'isolated' | 'user'
  model: string | undefined
  cwd: string | undefined
  limit: number
}): Promise<NativeSessionRow[]> {
  if (input.hostConfiguration !== 'user')
    throw new RetainedSessionError('the runner\'s own sessions are listed only by a Bridge started with BRIDGE_HOST_CONFIGURATION=user', 403, 'capability_denied')
  if (!input.model || !input.cwd || !isAbsolute(input.cwd))
    throw new RetainedSessionError('model and an absolute cwd query parameter are required', 400, 'invalid_request_error')
  const backend = input.registry.resolve(input.model) as (Partial<NativeSessionBackend> & { name: string }) | null
  if (!backend) throw new RetainedSessionError(`no backend serves model ${JSON.stringify(input.model)}`, 400, 'invalid_request_error')
  const rows = backend.nativeResume === true ? await listNativeSessions(backend.name, input.cwd, input.limit) : null
  if (!rows) throw new RetainedSessionError(`backend ${JSON.stringify(backend.name)} cannot continue a session its runner started`, 501, 'capability_denied')
  return rows
}
