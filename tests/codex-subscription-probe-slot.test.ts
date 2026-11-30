/**
 * Codex's subscription probe is a bounded metadata read, not a workload, so it takes no executor slot.
 *
 * Measured 2026-11-30 in a local graph map on one host slot: a map item's probe queued behind the item
 * holding the slot, timed out, and the item was refused as `subscription_required` ("Run: codex login")
 * on a signed-in host. With turns longer than the probe's own 10 s timeout, every queued item would be.
 *
 * Real CodexBackend probe and real app-server child; no inference. The slot is held by a real child.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { CodexBackend } from '../src/backends/codex.js'
import type { ChatRequest } from '../src/backends/types.js'
import { executorLimitsFromEnv, loadConfig } from '../src/config.js'
import { configureHostExecutor, hostExecutorSnapshot, hostSpawner } from '../src/executors/host.js'
import { terminateSpawned } from '../src/executors/process-tree.js'
import { createNativeCatalog } from '../src/native-catalog.js'

let root: string, bin: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-probe-slot-'))
  bin = join(root, 'codex.cjs')
  // A signed-in ChatGPT account on the built-in provider; any command but app-server would be an inference attempt.
  await writeFile(bin, `#!${process.execPath}
if (process.argv[2] !== 'app-server') process.exit(125)
const answers = {
  initialize: {},
  'config/read': { config: { model_provider: 'openai', model: 'probe-canary' }, origins: {} },
  'account/read': { account: { type: 'chatgpt' }, requiresOpenaiAuth: true },
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line)
  if (request.id !== undefined) process.stdout.write(JSON.stringify({ id: request.id, result: answers[request.method] ?? { data: [], nextCursor: null } }) + '\\n')
})
`, { mode: 0o700 })
})
afterAll(async () => {
  configureHostExecutor(executorLimitsFromEnv(process.env).host)
  await rm(root, { recursive: true, force: true })
})

it('admits a signed-in subscription while a turn holds the only host slot', async () => {
  configureHostExecutor({ maxConcurrency: 1, acquireDeadlineMs: 100, maxAcquireDeadlineMs: 1000 })
  const turn = await hostSpawner(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'ignore', 'ignore'] })
  try {
    expect(hostExecutorSnapshot()).toMatchObject({ in_flight: 1, max: 1 })
    const config = loadConfig({ BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin, BRIDGE_TRACE: 'off', BRIDGE_SUBSCRIPTIONS_ONLY: '1' })
    const request = { model: 'codex/openai/probe-canary', messages: [{ role: 'user', content: 'must never run' }] } as unknown as ChatRequest
    await createNativeCatalog(config, new CodexBackend({ bin, timeoutMs: 60_000, spawner: hostSpawner }).readCatalog, root)
      .admit(request, 'codex', new AbortController().signal)
    await request.subscriptionAdmission!.check({ model: request.model, cwd: root, env: { ...process.env, HOME: root }, flags: [], executor: 'host' })
    request.subscriptionAdmission!.require()
    // The probe ran beside the turn and left its slot alone.
    expect(hostExecutorSnapshot()).toMatchObject({ in_flight: 1, probes_in_flight: 0 })
  } finally {
    await terminateSpawned(turn)
    turn.release()
  }
}, 30_000)
