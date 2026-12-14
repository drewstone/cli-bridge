/**
 * Two retained Codex sessions on one ChatGPT sign-in, on a single-user Bridge, through the real Bridge listener.
 * A person runs Codex in two terminals on one sign-in; two sessions on their own Codex home are the same thing.
 * The server is tests/fixtures/codex-app-server.cjs. No model is called and the sign-in file holds no real token.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'codex-retained-two-sessions'
const MODEL = 'codex/tangle/canary-echo'
const FIXTURE = join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs')

describe('retained Codex sessions on the user\'s own ChatGPT sign-in', () => {
  let root: string, bridge: BridgeServer
  let counter = 0
  const open: string[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'codex-two-sessions-')))
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'work'))
    await mkdir(join(root, 'codex-home'))
    // The shape of a ChatGPT sign-in file. The values are not tokens.
    await writeFile(join(root, 'codex-home', 'auth.json'), JSON.stringify({
      tokens: { id_token: 'not-a-token', access_token: 'not-a-token', refresh_token: 'not-a-token', account_id: 'fixture-account' },
      last_refresh: new Date().toISOString(),
    }))
    const bin = join(root, 'bin', 'codex')
    await writeFile(bin, `#!${process.execPath}\n${await readFile(FIXTURE, 'utf8')}`, { mode: 0o700 })
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
    vi.stubEnv('TANGLE_API_KEY', 'router-key-for-the-fixture')
    vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_HOST_CONFIGURATION: 'user',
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

  const session = async () => {
    const id = `codex-two-${++counter}`
    open.push(id)
    const created = await call('/v1/sessions', { id, model: MODEL, cwd: await mkdtemp(join(root, 'work', 'session-')), host_configuration: 'user' })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return id
  }

  /** One turn, read to its terminal snapshot; `waiting` when the run has not ended within thirty seconds (a loaded host starts a runner slowly). */
  const turn = async (id: string, message: string) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, {
      turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}`, message })
    const body = await started.json() as { run: { id: string } }
    expect(started.status, JSON.stringify(body)).toBeLessThan(300)
    for (let attempt = 0; attempt < 300; attempt++) {
      const snapshot = await (await call(`/v1/runs/${encodeURIComponent(body.run.id)}`)).json() as { terminal?: boolean; status?: string }
      if (snapshot.terminal) return String(snapshot.status)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return 'waiting'
  }

  it('runs a turn on a second session while the first session is open, as a second terminal would', async () => {
    const first = await session()
    const second = await session()
    expect(await turn(first, 'remember fig')).toBe('done')
    // The first session's runner is alive between its turns. The second session does not wait for it to close.
    expect(await turn(second, 'remember plum')).toBe('done')
    expect(await turn(first, 'recall')).toBe('done')
  }, 120_000)
})
