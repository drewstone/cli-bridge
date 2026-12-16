/**
 * `/health` is liveness: a started Bridge answers it at once and starts no runner process for it.
 *
 * Measured 2026-12-16 on Tangle Sandboxes (#11641): the first `/health` of a cold Bridge took 0.6 to 0.8 s because it
 * ran every backend's `--version` (`opencode --version` alone 347 ms), and every client that waits for a started
 * Bridge (Braid's launcher, a fleet launcher's spawn preflight) waited for it. Readiness stays observable as
 * `/health?ready=1`, which measures.
 *
 * A real `codex` stand-in holds its `--version` open until the test releases it, behind a real listener.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'

const BOUND_MS = 500
let root: string

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'health-liveness-')))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  vi.stubEnv('BRIDGE_HEALTH_PROBE_TIMEOUT_MS', '20000')
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

/** A codex stand-in whose `--version` records itself and answers once `release` exists. */
async function heldCodex(name: string, version = 'codex-cli 0.172.0') {
  const bin = join(root, `${name}.cjs`)
  const log = join(root, `${name}.log`)
  const release = join(root, `${name}.release`)
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')
if (!process.argv.includes('--version')) process.exit(2)
const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(wait); console.log(${JSON.stringify(version)}) } }, 10)
`, { mode: 0o700 })
  const versions = async () => existsSync(log) ? (await readFile(log, 'utf8')).split('\n').filter((line) => line === '--version').length : 0
  return { bin, release: () => writeFile(release, ''), versions }
}

const start = (bin: string, data: string) => startServer({
  config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off', BRIDGE_BACKENDS: 'codex',
    CODEX_BIN: bin, BRIDGE_DATA_DIR: join(root, data) }), port: 0 },
  cwd: root, quiet: true, handleSignals: false,
})

type Health = { status: string; backends: Array<{ name: string; state: string; version?: string; detail?: string; cached?: boolean; probed_at?: string }> }

async function timed(url: string): Promise<{ ms: number; status: number; body: Health }> {
  const started = performance.now()
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
  const body = await response.json() as Health
  return { ms: performance.now() - started, status: response.status, body }
}

it('answers /health at once while a runner --version is held, and /health?ready=1 still measures it', async () => {
  const codex = await heldCodex('held')
  const server = await start(codex.bin, 'held-state')
  try {
    const cold = await timed(`${server.url}/health`)
    expect(cold.ms).toBeLessThan(BOUND_MS)
    expect(cold.status).toBe(200)
    expect(cold.body.status).toBe('ok')
    expect(cold.body.backends).toEqual([{ name: 'codex', state: 'unknown', detail: 'not measured yet; GET /health?ready=1 measures it' }])
    expect(await codex.versions()).toBe(0)

    const readiness = timed(`${server.url}/health?ready=1`)
    const deadline = Date.now() + 5_000
    while (await codex.versions() === 0) {
      expect(Date.now()).toBeLessThan(deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // The runner's --version is running and held: liveness still answers within the bound and says so.
    const held = await timed(`${server.url}/health`)
    expect(held.ms).toBeLessThan(BOUND_MS)
    expect(held.status).toBe(200)
    expect(held.body.backends[0]).toMatchObject({ name: 'codex', state: 'unknown', detail: 'being measured; GET /health?ready=1 waits for it' })

    await codex.release()
    const measured = await readiness
    expect(measured.status).toBe(200)
    expect(measured.body.backends[0]).toMatchObject({ name: 'codex', state: 'ready', version: 'codex-cli 0.172.0', cached: false })

    const after = await timed(`${server.url}/health`)
    expect(after.ms).toBeLessThan(BOUND_MS)
    expect(after.body.backends[0]).toMatchObject({ name: 'codex', state: 'ready', version: 'codex-cli 0.172.0', cached: true,
      probed_at: measured.body.backends[0]!.probed_at })
    expect(await codex.versions()).toBe(1)
  } finally {
    await codex.release()
    await server.close()
  }
}, 30_000)

it('reuses a stored version across a restart inside the readiness TTL, and measures a changed binary again', async () => {
  vi.stubEnv('BRIDGE_HEALTH_READY_CACHE_TTL_MS', '60000')
  try {
    const codex = await heldCodex('stored')
    await codex.release()
    const ready = async (data: string) => {
      const server = await start(codex.bin, data)
      try { return (await timed(`${server.url}/health?ready=1`)).body.backends[0] } finally { await server.close() }
    }
    expect(await ready('stored-state')).toMatchObject({ state: 'ready', version: 'codex-cli 0.172.0' })
    expect(await codex.versions()).toBe(1)
    // A new process on the same data directory: the session store answers, no --version runs.
    expect(await ready('stored-state')).toMatchObject({ state: 'ready', version: 'codex-cli 0.172.0' })
    expect(await codex.versions()).toBe(1)
    // Another data directory has no record of it.
    expect(await ready('other-state')).toMatchObject({ state: 'ready' })
    expect(await codex.versions()).toBe(2)
    // An upgraded binary is a different identity: measured again, at its own version.
    await heldCodex('stored', 'codex-cli 0.173.10')
    expect(await ready('stored-state')).toMatchObject({ state: 'ready', version: 'codex-cli 0.173.10' })
    expect(await codex.versions()).toBe(3)
  } finally {
    vi.stubEnv('BRIDGE_HEALTH_READY_CACHE_TTL_MS', '0')
  }
}, 30_000)
