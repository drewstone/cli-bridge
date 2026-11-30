/**
 * An embedding launcher sets executor limits through the config it passes to
 * `startServer`, not through the process environment.
 *
 * Measured 2026-11-30: a local `tangle graph run` embeds this server. Its map ran
 * 4 items at once, and the environment-shaped limits left bulk work 2 of 4 scope
 * slots and a 60 s wait, so the third and fourth items each failed with
 * `executor_saturated` and the map settled without them.
 *
 * A real OS child stands in for codex (no model is called) and runs about a
 * second per turn; one executor slot makes the second of two concurrent turns
 * wait. Both executors get the same limits, so the proof holds whether or not
 * this host has a systemd user manager.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { Config } from '../src/config.js'
import { loadConfig, startServer } from '../src/server.js'

const BEARER = 'embedded-executor-limits'
let root: string, bin: string

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'embedded-executor-limits-')))
  await mkdir(join(root, 'codex-home'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  bin = join(root, 'codex.cjs')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0) }
if (!process.argv.includes('exec')) process.exit(2)
fs.appendFileSync('launches', Date.now() + '\\n')
setTimeout(() => {
  for (const event of [
    { type: 'thread.started', thread_id: '01a22a31-c708-7820-b781-' + String(process.pid).padStart(12, '0') },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '{"answer":42}' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ]) fs.writeSync(1, JSON.stringify(event) + '\\n')
  fs.appendFileSync('settles', Date.now() + '\\n')
}, 1000)
`, { mode: 0o700 })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

/** What a served bridge reads: one slot and a 100 ms default wait, on both executors. */
const environment = (name: string): Config => loadConfig({
  BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin,
  BRIDGE_DATA_DIR: join(root, name, 'state'),
  BRIDGE_HOST_MAX_CONCURRENCY: '1', BRIDGE_HOST_ACQUIRE_DEADLINE_MS: '100',
  CLI_BRIDGE_SCOPE_MAX_CONCURRENCY: '1', CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS: '100',
})

/** Two turns at once through one server; each answer with the workspace's launch and settle times. */
async function twoTurns(name: string, config: Config, execution?: Record<string, unknown>) {
  const cwd = join(root, name)
  await mkdir(cwd, { recursive: true })
  const server = await startServer({ config: { ...config, port: 0 }, cwd, quiet: true, handleSignals: false })
  const headers = { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' }
  try {
    const health = await (await fetch(`${server.url}/health`, { headers })).json() as { executor: Record<string, unknown> }
    const turn = (index: number) => fetch(`${server.url}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'codex/gpt-6.2-astra', cwd, messages: [{ role: 'user', content: `turn ${index}` }],
        ...(execution ? { execution } : {}),
      }),
    }).then(async (response) => ({ status: response.status, body: await response.text() }))
    const answers = await Promise.all([turn(0), turn(1)])
    const times = async (file: string) => (await readFile(join(cwd, file), 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).map(Number)
    return { health: health.executor, answers, launches: await times('launches'), settles: await times('settles') }
  } finally {
    await server.close()
  }
}

it('refuses the second concurrent turn when the environment allows one slot and a 100 ms wait', async () => {
  const { health, answers, launches } = await twoTurns('environment', environment('environment'))
  expect(health).toMatchObject({ max: 1, acquire_deadline_ms: 100, max_acquire_deadline_ms: 900_000 })
  expect(answers.map(({ status }) => status).sort()).toEqual([200, 429])
  expect(answers.find(({ status }) => status === 429)?.body).toContain('executor_saturated')
  // The refusal came before spawn: one child ran.
  expect(launches).toHaveLength(1)
}, 30_000)

it('queues the second turn when the embedder sets the wait through Config.executors', async () => {
  const base = environment('embedded')
  const wait = 60_000
  // A single-tenant embedder waits for its own work, so its turns send no execution.acquireTimeoutMs: under the
  // environment's 100 ms default the second turn is refused, as the case above shows.
  const config: Config = {
    ...base,
    executors: {
      host: { ...base.executors!.host, acquireDeadlineMs: wait },
      scope: { ...base.executors!.scope, acquireDeadlineMs: wait },
    },
  }
  const { health, answers, launches, settles } = await twoTurns('embedded', config)
  expect(health).toMatchObject({ max: 1, acquire_deadline_ms: wait })
  expect(answers.map(({ status, body }) => [status, body.includes('{"answer":42}')])).toEqual([[200, true], [200, true]])
  // One slot: the second child started only after the first settled.
  expect(launches).toHaveLength(2)
  expect(launches[1]).toBeGreaterThanOrEqual(settles[0]!)
}, 30_000)
