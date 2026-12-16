/**
 * The session store's SQLite connection: Node's built-in `node:sqlite`, with the parts of better-sqlite3's interface
 * the store was written against. Those are transaction functions (BEGIN, or a savepoint when nested; rollback when the
 * body throws) and better-sqlite3's 5 s busy timeout, which the durable writer's second connection to the same file
 * waits on. The store is unencrypted, so the built-in module replaces a 28 MB native addon with nothing to install.
 */
import { DatabaseSync } from 'node:sqlite'

/** A prepared statement. Rows are `unknown` until a caller states their columns, as better-sqlite3's types have them. */
export interface Statement {
  run(...parameters: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  get(...parameters: unknown[]): unknown
  all(...parameters: unknown[]): unknown[]
}

export type Transaction<A extends unknown[], R> = ((...args: A) => R) & { immediate: (...args: A) => R }

export class Database {
  private readonly connection: DatabaseSync
  private depth = 0
  open = true

  constructor(path: string) {
    this.connection = new DatabaseSync(path)
    this.connection.exec('PRAGMA busy_timeout = 5000')
  }

  /** SQLite's own answer where Node exposes it (22.16 and later), otherwise whether a transaction here is running. */
  get inTransaction(): boolean {
    return (this.connection as { isTransaction?: boolean }).isTransaction ?? this.depth > 0
  }

  prepare(sql: string): Statement {
    return this.connection.prepare(sql) as unknown as Statement
  }

  exec(sql: string): void {
    this.connection.exec(sql)
  }

  pragma(source: string): void {
    this.connection.exec(`PRAGMA ${source}`)
  }

  close(): void {
    this.connection.close()
    this.open = false
  }

  /** Runs `body` in a transaction: an outer call commits or rolls back, a nested one releases or rolls back its savepoint. */
  transaction<A extends unknown[], R>(body: (...args: A) => R): Transaction<A, R> {
    const run = (begin: string) => (...args: A): R => {
      const nested = this.inTransaction
      this.connection.exec(nested ? 'SAVEPOINT nested' : begin)
      this.depth += 1
      try {
        const result = body(...args)
        this.connection.exec(nested ? 'RELEASE nested' : 'COMMIT')
        return result
      } catch (error) {
        try {
          if (this.inTransaction) this.connection.exec(nested ? 'ROLLBACK TO nested; RELEASE nested' : 'ROLLBACK')
        } catch {
          // SQLite rolls a transaction back by itself after some failures; the body's error is the one to report.
        }
        throw error
      } finally {
        this.depth -= 1
      }
    }
    return Object.assign(run('BEGIN'), { immediate: run('BEGIN IMMEDIATE') })
  }
}
