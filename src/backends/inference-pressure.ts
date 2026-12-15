import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { tryAcquireDataDirectoryLock } from '../runtime/single-instance.js'

export interface InferencePressure {
  root: string
  maxWaitMs: number
}

export class RetryLater extends Error {
  constructor(readonly seconds: number) {
    super('A shared plan is recovering from a provider rate limit')
  }
}

function resetTime(header: string | null): number {
  const now = Date.now()
  const deadline = header && /^\d+$/u.test(header) ? now + Number(header) * 1_000 : Date.parse(header ?? '')
  // A headerless refusal still needs a short quiet period across independent native clients.
  return Number.isSafeInteger(deadline) ? Math.max(deadline, now) : now + 1_000
}

async function pending(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => /^\d+\.[a-f0-9-]{36}$/u.test(name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

const until = (name: string) => Number.parseInt(name, 10)
async function forget(dir: string, markers: string[]) {
  await Promise.all(markers.map(async (name) => {
    try { await unlink(join(dir, name)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }))
}

// Each 429 publishes its own deadline atomically. A concurrent, shorter refusal cannot
// shorten the wait, and an older success can only clear markers it actually observed.
async function refuse(dir: string, header: string | null) {
  const reset = resetTime(header)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const prior = await pending(dir)
  await writeFile(join(dir, `${reset}.${randomUUID()}`), '', { flag: 'wx', mode: 0o600 })
  await forget(dir, prior.filter((name) => until(name) <= reset))
}

/** Share provider feedback across embedded Bridges. Only the first send after pressure
 * needs a lease. It owns the entire stream, and the native CLI still owns every retry. */
export async function admitGeneration(
  policy: InferencePressure, endpoint: string, key: string, signal: AbortSignal,
) {
  const account = createHash('sha256').update(endpoint).update('\0').update(key).digest('hex')
  const dir = join(policy.root, account)
  const refused = (header: string | null) => refuse(dir, header)
  const deadline = performance.now() + policy.maxWaitMs
  for (;;) {
    signal.throwIfAborted()
    const markers = await pending(dir)
    if (!markers.length) return { refused, finish: undefined }
    const delay = markers.reduce((latest, name) => Math.max(latest, until(name)), 0) - Date.now()
    const remaining = deadline - performance.now()
    if (remaining <= 0 || delay > remaining) throw new RetryLater(Math.max(1, Math.ceil(delay / 1_000)))
    if (delay > 0) {
      await sleep(Math.min(delay, 2_147_483_647), undefined, { signal })
      continue
    }
    const probe = tryAcquireDataDirectoryLock(dir)
    if (!probe) {
      await sleep(Math.min(remaining, 100 + Math.random() * 200), undefined, { signal })
      continue
    }
    let admitted = false
    try {
      const observed = await pending(dir)
      if (observed.some((name) => until(name) > Date.now())) continue
      admitted = true
      return { refused, finish: async (success: boolean) => {
        try { if (success) await forget(dir, observed) } finally { probe.release() }
      } }
    } finally {
      if (!admitted) probe.release()
    }
  }
}
