import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { localBackends } from '../src/config.js'

let root: string
let child: ChildProcess
let closed: Promise<unknown[]>
let url: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'bridge-modes-'))
  const probe = join(root, 'runner.cjs')
  await writeFile(probe, `#!${process.execPath}\nconsole.log("profile test 1.0.0")\n`, { mode: 0o700 })
  const runners = localBackends.map(row => row.name)
  child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { loadConfig, startServer } from '@tangle-network/cli-bridge'
    const bridge = await startServer({ config: { ...loadConfig(process.env), port: 0 },
      cwd: process.env.BRIDGE_DATA_DIR, quiet: true })
    process.send(bridge.url)
  `], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { PATH: process.env.PATH, HOME: root, BRIDGE_BACKENDS: runners.join(','),
      BRIDGE_DATA_DIR: root, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off', BRIDGE_HOST: '127.0.0.1',
      ...Object.fromEntries(runners.map(name => [name.toUpperCase() + '_BIN', probe])) },
  })
  closed = once(child, 'close')
  const [address] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
    closed.then(() => { throw new Error('Bridge exited during startup') })])
  if (typeof address !== 'string') throw new Error('Bridge did not return its address')
  url = address
})

afterAll(async () => {
  if (child && child.exitCode === null) child.kill('SIGTERM')
  if (closed) await closed
  if (root) await rm(root, { recursive: true, force: true })
})

async function post(path: string, body: unknown) {
  return fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8_000) })
}

it.each(localBackends)('permission modes are applied for every harness ($harness)', async ({ harness }) => {
  const native = ['claude-code', 'codex', 'opencode', 'pi'].includes(harness)
  if (native) {
    const profile = { name: 'review', permissions: { edit: 'deny', write: 'deny', bash: 'deny' } }
    const res = await post('/v1/sessions', { id: 'review-' + harness, model: harness, cwd: root, agent_profile: profile })
    const text = await res.text()
    if (harness === 'pi' && res.status === 501) expect(text).toContain('permissions')
    else expect(res.status, text).toBe(201)
    return
  }
  for (const rule of ['edit', 'bash', 'task']) {
    const agent_profile = { name: 'review', permissions: { [rule]: 'deny' } }
    const id = 'review-' + harness + '-' + rule
    for (const [path, body] of [
      ['/v1/sessions', { id, model: harness, cwd: root, agent_profile }],
      ['/v1/chat/completions', { model: harness, cwd: root, messages: [{ role: 'user', content: 'Hello' }], agent_profile }],
    ] as const) {
      const res = await post(path, body)
      const reply = await res.json() as { error?: { type?: string; message?: string } }
      expect(res.status, JSON.stringify(reply)).toBe(501)
      expect(reply.error?.type).toBe('capability_denied')
      expect(reply.error?.message).toContain(rule)
    }
    expect((await fetch(url + '/v1/sessions/' + id)).status).toBe(404)
  }
})

it('checks the effective profile on both routes', async () => {
  const agent_profile = { name: 'review', permissions: { edit: 'deny' },
    subagents: { helper: { prompt: 'Review.', permissions: { edit: 'allow' } } } }
  for (const [path, body] of [
    ['/v1/sessions', { id: 'child-modes', model: 'opencode', cwd: root, agent_profile }],
    ['/v1/chat/completions', { model: 'opencode', cwd: root, agent_profile, messages: [{ role: 'user', content: 'Hello' }] }],
  ] as const) {
    const reply = await post(path, body)
    expect(reply.status).toBe(501)
    expect(await reply.text()).toContain('subagents.helper.permissions.edit')
  }
})
