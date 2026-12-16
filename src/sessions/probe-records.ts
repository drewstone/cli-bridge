import { Database, type Statement } from './sqlite.js'

/**
 * Successful backend readiness probes, kept in the session store so a Bridge that restarts inside the readiness TTL
 * (`BRIDGE_HEALTH_READY_CACHE_TTL_MS`) reuses the version its predecessor read instead of starting `<bin> --version`
 * again. A row is a cache entry: failures are never written, and a row older than the TTL is never read.
 */
export const PROBE_RECORD_COLUMNS = [
  { name: 'probe_key', type: 'TEXT', notnull: 1, defaultValue: null, pk: 1 },
  { name: 'health_json', type: 'TEXT', notnull: 1, defaultValue: null, pk: 0 },
  { name: 'probed_at', type: 'INTEGER', notnull: 1, defaultValue: null, pk: 0 },
]

export function createProbeRecordSchema(db: Pick<Database, 'exec'>): void {
  db.exec(`CREATE TABLE IF NOT EXISTS backend_probes (
    probe_key TEXT NOT NULL PRIMARY KEY, health_json TEXT NOT NULL, probed_at INTEGER NOT NULL
  ) WITHOUT ROWID`)
}

/**
 * Its own connection to the store's file, so a probe never waits on another writer and never pays a FULL commit: the
 * main thread answers `/health`, and a durable writer holding the write lock would otherwise stall it for the 5 s busy
 * timeout. A write that finds the file locked is skipped; WAL readers do not wait for writers.
 */
export class ProbeRecords {
  private readonly db: Database
  private readonly select: Statement
  private readonly upsert: Statement
  private readonly retire: Statement

  constructor(path: string) {
    this.db = new Database(path)
    this.db.pragma('busy_timeout = 0')
    this.db.pragma('synchronous = NORMAL')
    this.select = this.db.prepare('SELECT health_json, probed_at FROM backend_probes WHERE probe_key = ? AND probed_at > ?')
    this.upsert = this.db.prepare('INSERT INTO backend_probes (probe_key, health_json, probed_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT (probe_key) DO UPDATE SET health_json = excluded.health_json, probed_at = excluded.probed_at')
    this.retire = this.db.prepare('DELETE FROM backend_probes WHERE probed_at <= ?')
  }

  /** The stored verdict for `key` measured after `since`, if any. */
  read(key: string, since: number): { health: unknown; probedAt: number } | undefined {
    try {
      const row = this.select.get(key, since) as { health_json: string; probed_at: number } | undefined
      return row ? { health: JSON.parse(row.health_json), probedAt: row.probed_at } : undefined
    } catch {
      return undefined
    }
  }

  /** Stores one verdict and drops every row the TTL already retired, so the table holds a row per live probe identity. */
  write(key: string, health: unknown, probedAt: number, retiredBefore: number): void {
    try {
      this.upsert.run(key, JSON.stringify(health), probedAt)
      this.retire.run(retiredBefore)
    } catch {
      // Locked or read-only: the next probe measures again, which is what an empty cache does.
    }
  }

  close(): void {
    if (this.db.open) this.db.close()
  }
}
