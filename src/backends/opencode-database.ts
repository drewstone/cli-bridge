import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { canonicalizeJailPath } from '../jail/types.js'
import type { SessionRecord } from '../sessions/store.js'
import { BackendError, type ChatRequest } from './types.js'

export function opencodeSessionId(req: ChatRequest, session: SessionRecord | null): string | undefined {
  return req.session_id ?? session?.externalId
}

/** The launcher and the terminal transcript exporter must bind the same session file. */
export function opencodeSessionDatabase(home: string, externalId: string, generation?: string): string {
  const identity = generation ? JSON.stringify([externalId, generation]) : externalId
  const key = createHash('sha256').update(identity).digest('hex')
  const filename = `bridge-session-${key}.db`
  const previous = join(home, '.local', 'share', 'opencode', filename)
  // A scoped plan has no mounted provider directory. The jail always creates XDG_STATE_HOME.
  return existsSync(previous) ? previous : join(home, '.local', 'state', filename)
}

/**
 * A fresh store for a restricted session whose agents can delegate. It remains available for
 * transcript export after the process ends. Only this server and its child sessions use it.
 */
export function opencodeDelegationDatabase(req: ChatRequest, session: SessionRecord | null, stateDir: string | undefined,
  generation: string): string {
  const externalId = opencodeSessionId(req, session)
  if (!externalId || session?.internalId)
    throw new BackendError('OpenCode needs a fresh retained session for this permission policy', 'capability_denied')
  if (req.jailSpec) return opencodeSessionDatabase(canonicalizeJailPath(req.jailSpec.root), externalId, generation)
  if (!stateDir) throw new BackendError('OpenCode requires a retained state directory for this permission policy', 'capability_denied')
  const dir = resolve(stateDir, 'permission-sessions')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, generation + '.db')
}

/**
 * Graph nodes can share a cwd and jail HOME. OpenCode initializes SQLite before
 * serving a turn, so separate native sessions must not race on that HOME's cold
 * default database. Keep a stable file for every resumable Bridge session.
 * Existing native sessions predate this binding and remain in their original
 * default store; neither their bytes nor native IDs are migrated.
 */
export function opencodeDatabaseEnv(req: ChatRequest, session: SessionRecord | null): NodeJS.ProcessEnv {
  if (!req.jailSpec) return {}
  const externalId = opencodeSessionId(req, session)
  if (!externalId) return {}
  const database = opencodeSessionDatabase(canonicalizeJailPath(req.jailSpec.root), externalId)
  if (session?.internalId && !existsSync(database)) return {}
  return { OPENCODE_DB: database }
}
