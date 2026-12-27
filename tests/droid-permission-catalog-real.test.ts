import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const bin = process.env.DROID_BIN

it.skipIf(!bin)('refuses a restricted Droid profile before opening its native session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'droid-admission-'))
  let bridge: BridgeServer | undefined
  try {
    await symlink(resolve(bin!), join(cwd, 'native-droid'))
    const wrapper = join(cwd, 'droid')
    await writeFile(wrapper, [
      '#!/bin/sh',
      'dir=$(dirname "$0")',
      'echo "$1" >> "$dir/calls"',
      'export FACTORY_AIRGAP_ENABLED=true FACTORY_HOME_OVERRIDE="$dir"',
      'exec "$dir/native-droid" "$@"',
    ].join('\n'), { mode: 0o700 })
    bridge = await startServer({ cwd, quiet: true, handleSignals: false, config: {
      ...loadConfig({ BRIDGE_BACKENDS: 'factory-droids', DROID_BIN: wrapper, BRIDGE_HOST: '127.0.0.1',
        BRIDGE_DATA_DIR: join(cwd, 'state'), BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' }), port: 0,
    } })
    const response = await fetch(bridge.url + '/v1/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'review', cwd, model: 'factory-droids/custom:catalog',
        agent_profile: { name: 'review', permissions: { edit: 'deny', write: 'deny', bash: 'deny' } } }),
      signal: AbortSignal.timeout(30_000),
    })
    expect(response.status).toBe(501)
    expect(await response.json()).toMatchObject({
      error: { type: 'capability_denied', message: expect.stringMatching(/factory-droids.*permissions/), provider_dispatch: 'not_started' },
    })
    const calls = (await readFile(join(cwd, 'calls'), 'utf8')).trim().split('\n')
    expect(calls).toContain('--version')
    expect(calls).not.toContain('exec')
  } finally {
    try { await bridge?.close() } finally { await rm(cwd, { recursive: true, force: true }) }
  }
}, 90_000)
