import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalizeJailPath } from '../jail/types.js'
import type { SessionRecord } from '../sessions/store.js'
import type { ChatRequest } from './types.js'

export function opencodeSessionId(req: ChatRequest, session: SessionRecord | null): string | undefined {
  return req.session_id ?? session?.externalId
}

/** The launcher and the terminal transcript exporter must bind the same session file. */
export function opencodeSessionDatabase(home: string, externalId: string): string {
  const key = createHash('sha256').update(externalId).digest('hex')
  const filename = `bridge-session-${key}.db`
  const previous = join(home, '.local', 'share', 'opencode', filename)
  // A scoped plan has no mounted provider directory. The jail always creates XDG_STATE_HOME.
  return existsSync(previous) ? previous : join(home, '.local', 'state', filename)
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
