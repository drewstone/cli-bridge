import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

describe('OpenClaw, Hermes and Grok profile admission', () => {
  const harnesses = ['openclaw', 'hermes', 'grok'] as const
  let root: string, calls: string, bridge: BridgeServer

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'profile-admission-')))
    calls = join(root, 'native-calls.txt')
    await writeFile(calls, '')
    const bin = join(root, 'runner.cjs')
    await writeFile(bin, `#!${process.execPath}
if (process.argv[2] === '--version') {
  console.log('0.0.0 (fixture)')
} else {
  require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)))
  process.exitCode = 1
}
`, { mode: 0o700 })
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'),
      BRIDGE_BACKENDS: harnesses.join(','), OPENCLAW_BIN: bin, HERMES_BIN: bin, GROK_BIN: bin,
      BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })

  afterAll(async () => {
    await bridge?.close()
    if (root) await rm(root, { recursive: true, force: true })
  })

  const child = { description: 'Summarizes text', prompt: 'Summarize the supplied text.' }
  const readOnly = { edit: 'deny', write: 'deny', bash: 'deny' }
  const policies = [
    { scope: 'parent', profile: { permissions: readOnly }, field: 'permissions' },
    { scope: 'parent with a delegate', profile: { permissions: readOnly, subagents: { helper: child } }, field: 'permissions' },
    { scope: 'delegate permission', profile: { subagents: { helper: { ...child, permissions: { edit: 'deny' } } } }, field: 'permissions' },
    { scope: 'delegate tool', profile: { subagents: { helper: { ...child, tools: { bash: false } } } }, field: 'tools' },
  ]

  const cases = harnesses.flatMap((model) => policies.map((policy) => ({ model, ...policy })))
  it.each(cases)('refuses $model $scope restrictions before starting a turn or retaining a session', async ({ model, profile, field }) => {
    const id = `admission-${randomUUID()}`
    const request = { model, cwd: root, agent_profile: { name: 'reader', ...profile } }
    const endpoints = [
      { path: '/v1/chat/completions', body: { ...request, stream: false,
        ...(model === 'grok' ? { interaction_policy: 'unattended-allow' } : {}), messages: [{ role: 'user', content: 'Hello.' }] } },
      { path: '/v1/sessions', body: { ...request, id, interaction_policy: 'unattended-allow' } },
    ]
    for (const { path, body } of endpoints) {
      const response = await fetch(`${bridge.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
      const result = await response.json()
      expect(response.status, `${path}: ${JSON.stringify(result)}`).toBe(501)
      expect(result).toMatchObject({ error: { type: 'capability_denied', provider_dispatch: 'not_started',
        message: expect.stringContaining(`${model} cannot enforce agent_profile.${field}`) } })
      expect(await readFile(calls, 'utf8')).toBe('')
    }
    const session = await fetch(`${bridge.url}/v1/sessions/${id}`, { signal: AbortSignal.timeout(15_000) })
    expect(session.status).toBe(404)
  }, 45_000)
})
