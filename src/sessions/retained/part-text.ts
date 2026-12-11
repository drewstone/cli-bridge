import type Database from 'better-sqlite3'
import type { RuntimeEventEnvelope } from '@tangle-network/agent-interface'

type Event = RuntimeEventEnvelope['event']
interface Tail { stream: number; text: string }
const BLOCK = 2048
const ACTIVE_PARTS = 64

export const PART_BLOCK_COLUMNS = [
  { name: 'session_id', type: 'TEXT', notnull: 1, defaultValue: null, pk: 1 },
  { name: 'stream', type: 'INTEGER', notnull: 1, defaultValue: null, pk: 2 },
  { name: 'block', type: 'INTEGER', notnull: 1, defaultValue: null, pk: 3 },
  { name: 'text_json', type: 'TEXT', notnull: 1, defaultValue: null, pk: 0 },
]

/** Each event names an immutable prefix. Only the last partial block can grow, which
 * bounds each incremental SQLite write even for long, Unicode-heavy provider turns. */
export class RetainedPartText {
  private readonly active = new Map<string, Tail>()
  private readonly put: Database.Statement
  private readonly blocks: Database.Statement

  constructor(db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS retained_part_blocks (
      session_id TEXT NOT NULL, stream INTEGER NOT NULL, block INTEGER NOT NULL, text_json TEXT NOT NULL,
      PRIMARY KEY (session_id, stream, block)
    ) WITHOUT ROWID`)
    this.put = db.prepare(`INSERT INTO retained_part_blocks (session_id, stream, block, text_json) VALUES (?, ?, ?, ?)
      ON CONFLICT (session_id, stream, block) DO UPDATE SET text_json = excluded.text_json`)
    this.blocks = db.prepare('SELECT block, text_json FROM retained_part_blocks WHERE session_id = ? AND stream = ? AND block BETWEEN ? AND ? ORDER BY block')
  }

  prepare(session: string, sequence: number, run: string, event: Event, nested: boolean) {
    if (nested || event.type !== 'message.part.updated' || (event.part.type !== 'text' && event.part.type !== 'reasoning')
      || event.part.text.length < 256) return { json: JSON.stringify(event) }
    const part = event.part
    const key = JSON.stringify([session, run, part.sessionID, part.messageID, part.id, part.type])
    const prior = this.active.get(key)
    const text = part.text
    const extendsPrior = prior && text.startsWith(prior.text)
    const stream = extendsPrior ? prior.stream : sequence
    const start = extendsPrior ? prior.text.length : 0
    for (let i = start; i < text.length; ) {
      const block = Math.floor(i / BLOCK)
      const end = (block + 1) * BLOCK
      // JSON preserves lone UTF-16 surrogates, including pairs split by the block boundary.
      this.put.run(session, stream, block, JSON.stringify(text.slice(block * BLOCK, end)))
      i = end
    }
    return {
      json: JSON.stringify({ ...event, part: { ...part, text: [stream, text.length] } }),
      committed: () => {
        // A connection never shares a writable stream with another writer. Cold or
        // evicted parts begin a new stream, and failed transactions publish no tail.
        this.active.delete(key)
        this.active.set(key, { stream, text })
        if (this.active.size > ACTIVE_PARTS) this.active.delete(this.active.keys().next().value!)
      },
    }
  }

  read(session: string, sequence: number, json: string, cache?: Map<number, string>): Event {
    const event = JSON.parse(json)
    if (event.type !== 'message.part.updated' || !Array.isArray(event.part?.text)) return event
    const [stream, length] = event.part.text
    if (event.part.text.length !== 2 || !Number.isSafeInteger(stream) || stream < 1 || stream > sequence ||
        !Number.isSafeInteger(length) || length < 1 || (event.part.type !== 'text' && event.part.type !== 'reasoning')) {
      throw new Error('Invalid retained part text reference')
    }
    let text = cache?.get(stream) ?? ''
    if (text.length < length) {
      const start = Math.floor(text.length / BLOCK)
      const end = Math.floor((length - 1) / BLOCK)
      const rows = this.blocks.all(session, stream, start, end) as Array<{ block: number; text_json: string }>
      text = text.slice(0, start * BLOCK) + rows.map((row, index) => {
        const value: unknown = JSON.parse(row.text_json)
        if (row.block !== start + index || typeof value !== 'string' || value.length > BLOCK || (index < rows.length - 1 && value.length !== BLOCK)) {
          throw new Error('Invalid retained part text block')
        }
        return value
      }).join('')
      cache?.set(stream, text)
    }
    if (text.length < length) throw new Error('Incomplete retained part text')
    event.part.text = text.slice(0, length)
    return event
  }
}
