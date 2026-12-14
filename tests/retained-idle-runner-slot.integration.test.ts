/**
 * Executor slots of retained sessions on a single-user Bridge, through the real Bridge listener, with one host
 * slot and a four-second wait for it. A person keeps several conversations open; only the ones whose turn is running count against the bound.
 * The server is tests/fixtures/codex-app-server.cjs. No model is called.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'retained-idle-runner-slot'
const MODEL = 'codex/tangle/canary-echo'
const FIXTURE = join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs')

describe('executor slots of retained sessions on a single-user Bridge with one host slot', () => {
  let root: string, bridge: BridgeServer
  let counter = 0
  const open: string[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'idle-runner-slot-')))
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'work'))
    await mkdir(join(root, 'codex-home'))
    const bin = join(root, 'bin', 'codex')
    await writeFile(bin, `#!${process.execPath}\n${await readFile(FIXTURE, 'utf8')}`, { mode: 0o700 })
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
    vi.stubEnv('TANGLE_API_KEY', 'router-key-for-the-fixture')
    vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_HOST_CONFIGURATION: 'user',
        BRIDGE_HOST_MAX_CONCURRENCY: '1', BRIDGE_HOST_ACQUIRE_DEADLINE_MS: '4000',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
  }, 60_000)
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })
  afterAll(async () => {
    await bridge?.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const session = async (mode: 'user' | 'isolated') => {
    const id = `idle-slot-${++counter}`
    open.push(id)
    const created = await call('/v1/sessions', { id, model: MODEL, cwd: await mkdtemp(join(root, 'work', 'session-')), host_configuration: mode })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return id
  }

  /** Asks for one turn. The answer is the HTTP status, the body text, and the run id when the turn was admitted. */
  const start = async (id: string, message: string) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, {
      turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}`, message })
    const text = await started.text()
    return { status: started.status, text, run: started.status < 300 ? (JSON.parse(text) as { run: { id: string } }).run.id : null }
  }

  /** Reads an admitted run to its terminal status; `waiting` when it has not ended within thirty seconds. */
  const settle = async (run: string | null) => {
    if (!run) return 'not admitted'
    for (let attempt = 0; attempt < 300; attempt++) {
      const snapshot = await (await call(`/v1/runs/${encodeURIComponent(run)}`)).json() as { terminal?: boolean; status?: string }
      if (snapshot.terminal) return String(snapshot.status)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return 'waiting'
  }

  const turn = async (id: string, message: string) => {
    const started = await start(id, message)
    expect(started.status, started.text).toBeLessThan(300)
    return await settle(started.run)
  }

  const slotsInUse = async () => ((await (await call('/health')).json()) as { executor: { in_flight: number } }).executor.in_flight

  it('counts a session against the bound only while its turn runs', async () => {
    const first = await session('user')
    const second = await session('user')
    expect(await turn(first, 'remember fig')).toBe('done')
    // The first session stays open and its runner stays alive. It holds no slot between turns, so the second runs.
    // The slot comes back when the turn is committed, a moment after the run reads as done.
    await expect.poll(slotsInUse, { timeout: 15_000 }).toBe(0)
    expect(await turn(second, 'remember plum')).toBe('done')
    expect(await turn(first, 'recall')).toBe('done')

    // The bound still counts running turns. While the first session's turn runs, the second session's turn waits
    // its deadline and is refused; when the first is done, the second session runs a turn again.
    const long = await start(first, 'wait 12')
    expect(long.status, long.text).toBeLessThan(300)
    const refused = await start(second, 'recall')
    expect({ status: refused.status, saturated: refused.text.includes('executor_saturated') }).toEqual({ status: 429, saturated: true })
    expect(await settle(long.run)).toBe('done')
    await expect.poll(slotsInUse, { timeout: 15_000 }).toBe(0)
    expect(await turn(second, 'recall')).toBe('done')
  }, 120_000)

  it('leaves an isolated session its slot for the life of its runner', async () => {
    const first = await session('isolated')
    const second = await session('isolated')
    expect(await turn(first, 'remember fig')).toBe('done')
    expect(await slotsInUse()).toBe(1)
    const refused = await start(second, 'remember plum')
    expect({ status: refused.status, saturated: refused.text.includes('executor_saturated') }).toEqual({ status: 429, saturated: true })
    expect((await call(`/v1/sessions/${first}/close`, {})).status).toBeLessThan(300)
    expect(await turn(second, 'remember plum')).toBe('done')
  }, 120_000)
})
