import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { open, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  BOUND_HARNESS_SESSION_READ_LIMITS as bounds, locateDeclaredSessionFiles,
  nativeStoreSessions, readHeldSessionFile,
} from '@tangle-network/harness-sessions'
import { createPrivateTemporaryRoot, type PrivateTemporaryRoot } from '../runtime/private-temporary.js'

export async function exportBoundOpenCodeFamily(input: {
  home: FileHandle
  uid: number
  relativeStore: string
  database: string
  nativeSessionId: string
  messageId?: string
  nativeExecutable: string
  cwd: string
}) {
  const { home, uid, relativeStore, database, nativeSessionId, nativeExecutable, cwd } = input
  const signal = AbortSignal.timeout(30_000)
  const { files, rejected } = await locateDeclaredSessionFiles({
    home, uid, maxEntries: bounds.maxFiles, signal,
    stores: [{ store: 'opencode', root: relativeStore, matches: (path) => path === database || path === `${database}-wal` }],
  })
  let scratch: PrivateTemporaryRoot | undefined
  try {
    if (rejected.length || !files.some((file) => basename(file.path) === database))
      throw new Error('The exact OpenCode database was unavailable')
    // SQLite may need the WAL. Give the exporter a private in-memory copy and no account environment.
    scratch = createPrivateTemporaryRoot('/dev/shm', '.cli-bridge-opencode-export-')
    let remaining = bounds.maxTotalBytes
    for (const file of files) {
      if ((await file.handle.stat()).nlink !== 1) throw new Error('OpenCode database files must belong to one native store')
      const bytes = await readHeldSessionFile(file.handle, remaining, signal)
      remaining -= bytes.byteLength
      await writeFile(join(scratch.path, basename(file.path)), bytes, { flag: 'wx', mode: 0o600 })
    }
    const db = join(scratch.path, database)
    const sessions = await nativeStoreSessions(db, { harness: 'opencode' })
    const root = sessions.find((session) => session.nativeSessionId === nativeSessionId)
    if (!root || root.cwd !== cwd || root.parentNativeSessionId || sessions.length > bounds.maxFiles)
      throw new Error('The OpenCode database does not match the native execution')
    const children = new Map<string, typeof sessions>()
    for (const session of sessions) {
      if (!/^[a-zA-Z0-9_-]+$/u.test(session.nativeSessionId)) throw new Error('Invalid OpenCode session identity')
      const parent = session.parentNativeSessionId
      if (parent !== null) children.set(parent, [...(children.get(parent) ?? []), session])
    }
    const family = new Map([[nativeSessionId, root]])
    for (const id of family.keys()) {
      for (const session of children.get(id) ?? []) {
        if (family.has(session.nativeSessionId)) throw new Error('Cyclic OpenCode session family')
        family.set(session.nativeSessionId, session)
      }
    }
    if (family.size !== sessions.length) throw new Error('OpenCode database contains a different native family')
    const exports = []
    let total = 0
    for (const session of family.values()) {
      const id = session.nativeSessionId
      const limit = Math.min(bounds.maxFileBytes, bounds.maxTotalBytes - total)
      const output = join(scratch.path, 'export.json')
      const handle = await open(output, 'wx+', 0o600)
      let bytes: Buffer
      try {
        // OpenCode can exit before its piped stdout drains. A private regular
        // file receives the complete export, with the write limit set by Linux.
        const childProcess = spawn('/usr/bin/prlimit', [
          `--fsize=${limit}:${limit}`, '--', nativeExecutable, 'export', id, '--pure',
        ], {
          signal, cwd: scratch.path, stdio: ['ignore', handle.fd, 'ignore'],
          env: { PATH: process.env.PATH, HOME: scratch.path, TMPDIR: scratch.path,
            OPENCODE_DB: db, OPENCODE_DISABLE_AUTOUPDATE: 'true' },
        })
        const [exitCode] = await once(childProcess, 'close')
        if (exitCode !== 0) throw new Error('The bounded OpenCode export did not complete')
        bytes = await readHeldSessionFile(handle, limit, signal)
        // A live database and WAL can change between held reads. Refuse an export from an older turn.
        if (id === nativeSessionId && input.messageId) {
          const exported = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes))
          if (exported.messages?.at(-1)?.info?.id !== input.messageId)
            throw new Error('The OpenCode export does not reach the observed native message')
        }
      } finally {
        try { await handle.close() }
        finally { await unlink(output) }
      }
      total += bytes.byteLength
      const path = id === nativeSessionId ? `${id}.json` : `${nativeSessionId}/${id}.json`
      exports.push({ path, nativeSessionId: id, parentNativeSessionId: session.parentNativeSessionId, bytes })
    }
    return exports
  } finally {
    try { await Promise.all(files.map((file) => file.handle.close())) }
    finally { scratch?.cleanup() }
  }
}
