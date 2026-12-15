/**
 * Session admin endpoints — list / delete session mappings. Useful for
 * debugging "which conversation am I resuming?" and for clearing state
 * after a backend rewrites its internal session format.
 */

import { Hono } from 'hono'
import type { SessionStore } from '../sessions/store.js'
import type { RetainedSessionService } from '../sessions/retained.js'
import type { RetainedJournalBinding } from '../backends/types.js'

export function mountSessions(app: Hono, deps: {
  sessions: SessionStore
  /** The retained API shares this resource path with legacy session mappings. */
  retained?: Pick<RetainedSessionService, 'list'>
  observedJournals?: ReadonlyMap<string, RetainedJournalBinding>
}): void {
  app.get('/v1/sessions', (c) => {
    const sessionId = c.req.query('session_id'), backend = c.req.query('backend')
    if (sessionId !== undefined && !backend)
      return c.json({ error: { message: 'backend is required with session_id', type: 'invalid_request_error' } }, 400)
    const parsed = Number.parseInt(c.req.query('limit') ?? '50', 10)
    const limit = Number.isNaN(parsed) ? 50 : Math.min(Math.max(1, parsed), 500)
    const session = sessionId === undefined ? null : deps.sessions.get(sessionId, backend!)
    // An embedded reader has authority only for the exact retained run its host observed.
    // Keep that binding out of the mutable session metadata and the ordinary session list.
    const journal = sessionId === undefined ? undefined : deps.observedJournals?.get(sessionId)
    if (!session && journal && journal.store.harness === backend) {
      const retained = deps.sessions.getRetained(journal.sessionId)
      if (retained?.runId === journal.runId && retained.backend === backend && retained.internalId === journal.nativeSessionId)
        return c.json({ object: 'list', data: [{ externalId: retained.id, internalId: retained.internalId, backend,
          cwd: journal.cwd, metadata: { agent_profile_binding: { effectiveProfileDigest: journal.profileDigest },
            effective_native_store: { ...journal.store, nativeSessionId: journal.nativeSessionId,
              runId: journal.runId, requestDigest: journal.requestDigest } } }] })
    }
    const data = sessionId === undefined ? deps.sessions.list(limit) : session ? [session] : []
    if (!deps.retained) return c.json({ data })
    return c.json({ object: 'list', data: sessionId === undefined ? [...deps.retained.list(limit), ...data] : data })
  })

  app.delete('/v1/sessions/:externalId', (c) => {
    const externalId = c.req.param('externalId')
    const backend = c.req.query('backend') ?? undefined
    const deleted = deps.sessions.delete(externalId, backend)
    return c.json({ deleted })
  })
}
