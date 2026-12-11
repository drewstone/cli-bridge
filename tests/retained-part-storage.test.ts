import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import type { RuntimeEventEnvelope } from '@tangle-network/agent-interface'
import { SessionStore } from '../src/sessions/store.js'

it('replays exact legacy and incrementally stored events after restart, interleaving, rewrites, and a failed transaction', () => {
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
    const through = 399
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
    const tail = store.retainedEventsAfterRun('session', 'first', 350)
    expect(serialized(tail.map(r => r.envelope))).toEqual(serialized(records.filter(r => r.runId === 'first' && r.sequence > 350)))
    const duplicate = store.appendRetainedEvent('session', event(2, prefix))
    expect(serialized([duplicate.envelope])).toEqual(serialized([records[1]!]))
    expect(() => store.appendRetainedEvent('session', event(2, prefix + 'conflict'))).toThrow(/conflicts/)
    expect(serialized([store.latestRetainedEvent('session')!.envelope])).toEqual(serialized([records.at(-1)!]))
  } finally { sql.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
})
