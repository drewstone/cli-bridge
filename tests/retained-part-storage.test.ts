import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from '../src/sessions/sqlite.js'
import { expect, it } from 'vitest'
import type { RuntimeEventEnvelope } from '@tangle-network/agent-interface'
import { opencodeNativeCapabilities } from '../src/backends/opencode-native-start.js'
import { RunRegistry } from '../src/runs/registry.js'
import { RetainedEvents } from '../src/sessions/retained/events.js'
import { RetainedSessionState } from '../src/sessions/retained/state.js'
import { RETAINED_EVENT_PAGE_SIZE, SessionStore } from '../src/sessions/store.js'

it('replays exact legacy and incrementally stored events after restart, interleaving, rewrites, and a failed transaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retained-part-history-'))
  const dbFile = join(dir, 'sessions.sqlite')
  let store = new SessionStore(dir)
  const sql = new Database(dbFile)
  const records: RuntimeEventEnvelope[] = []
  function event(sequence: number, text: string, runId = 'first'): RuntimeEventEnvelope {
    return { runId, eventId: `saved-${runId}-${sequence}`, sequence, receivedAt: '2026-01-01T00:00:00.000Z',
      event: { type: 'message.part.updated', part: {
        id: 'incremental', messageID: 'answer', sessionID: 'session', type: 'text', text,
      }, delta: text.slice(-1) } }
  }
  const add = (e: RuntimeEventEnvelope) => records.push(store.appendRetainedEvent('session', e).envelope)
  try {
    add(event(1, 'legacy'))
    store.close()
    sql.exec('DROP TABLE retained_part_blocks')
    store = new SessionStore(dir)
    const prefix = 'a'.repeat(2047) + '🌱\u0000'
    add(event(2, prefix))
    add(event(1, 'b'.repeat(500), 'other'))
    const peer = new SessionStore(dir)
    try { records.push(peer.appendRetainedEvent('session', event(3, prefix + 'peer')).envelope) }
    finally { peer.close() }
    sql.exec("CREATE TRIGGER fail_event BEFORE INSERT ON retained_events BEGIN SELECT RAISE(FAIL, 'test rollback'); END")
    expect(() => add(event(4, prefix + 'discard'))).toThrow('test rollback')
    sql.exec('DROP TRIGGER fail_event')
    let text = prefix
    const through = 2 * RETAINED_EVENT_PAGE_SIZE
    for (let i = 4; i <= through; i++) { text += 'μ'; add(event(i, text)) }
    const storage = sql.prepare(`SELECT
      (SELECT SUM(length(CAST(event_json AS BLOB))) FROM retained_events) +
      (SELECT SUM(length(CAST(text_json AS BLOB))) FROM retained_part_blocks) AS bytes`).get() as { bytes: number }
    expect(storage.bytes).toBeLessThan(records.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r.event)), 0) / 4)
    add(event(through + 1, 'rewritten'.repeat(100)))
    store.close()
    store = new SessionStore(dir)
    add(event(through + 2, 'rewritten'.repeat(100) + '✔'))
    const serialized = (rows: typeof records) => rows.map(r => ({ ...r, event: JSON.stringify(r.event) }))
    expect(serialized(store.retainedEventsAfter('session').map(r => r.envelope))).toEqual(serialized(records))
    const tail = store.retainedEventsAfterRun('session', 'first', 20)
    expect(serialized(tail.map(r => r.envelope))).toEqual(serialized(records.filter(r => r.runId === 'first' && r.sequence > 20)))

    // A bad row on the next page must not block an earlier cursor. After
    // restoring that row, a reconnect reads exactly the unconsumed suffix.
    const runs = new RunRegistry()
    const replay = new RetainedEvents(store, runs, new RetainedSessionState(store, runs))
    const read = new AbortController()
    const observed: RuntimeEventEnvelope[] = []
    const consume = async (after: number) => {
      for await (const row of replay.runEvents('first', after, read.signal)) observed.push(row.envelope)
    }
    const key = ['session', 'first', RETAINED_EVENT_PAGE_SIZE + 1]
    const where = 'WHERE session_id=? AND run_id=? AND sequence=?'
    const saved = (sql.prepare('SELECT event_json FROM retained_events ' + where).get(...key) as { event_json: string }).event_json
    const replace = sql.prepare('UPDATE retained_events SET event_json=? ' + where)
    replace.run('{', ...key)
    await expect(consume(0)).rejects.toThrow(SyntaxError)
    expect(observed).toHaveLength(RETAINED_EVENT_PAGE_SIZE)
    replace.run(saved, ...key)
    await consume(observed.at(-1)!.sequence)
    expect(serialized(observed)).toEqual(serialized(records.filter(r => r.runId === 'first')))

    // Pause a session reader while an independent writer commits. Disconnect
    // midway through a page and resume by session cursor, not run sequence.
    store.createRetained({ id: 'session', createRequestDigest: 'test', backend: 'opencode',
      model: 'test', capabilities: opencodeNativeCapabilities() })
    const client = new AbortController()
    const session: RuntimeEventEnvelope[] = []
    for await (const row of replay.sessionEvents('session', 0, client.signal)) {
      session.push(row.envelope)
      if (session.length === 1) {
        const writer = new SessionStore(dir)
        try { records.push(writer.appendRetainedEvent('session', event(2, 'later', 'other')).envelope) }
        finally { writer.close() }
      }
      if (session.length === RETAINED_EVENT_PAGE_SIZE + 2) client.abort()
    }
    expect(session).toHaveLength(RETAINED_EVENT_PAGE_SIZE + 2)
    for await (const row of replay.sessionEvents('session', Number(session.at(-1)!.cursor), read.signal)) {
      session.push(row.envelope)
    }
    expect(serialized(session)).toEqual(serialized(records))
    await runs.shutdown(1_000)

    const duplicate = store.appendRetainedEvent('session', event(2, prefix))
    expect(serialized([duplicate.envelope])).toEqual(serialized([records[1]!]))
    expect(() => store.appendRetainedEvent('session', event(2, prefix + 'conflict'))).toThrow(/conflicts/)
    expect(serialized([store.latestRetainedEvent('session')!.envelope])).toEqual(serialized([records.at(-1)!]))
  } finally { sql.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
})
