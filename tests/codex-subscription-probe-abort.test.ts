/** Real CodexBackend probe, real app-server child and real abort signals at the subscription admission boundary. No inference. */
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CodexBackend } from '../src/backends/codex.js'
import type { ChatRequest } from '../src/backends/types.js'
import { loadConfig } from '../src/config.js'
import { createNativeCatalog } from '../src/native-catalog.js'
import { describeRunFailure } from '../src/runs/error-shape.js'
import { closedNetwork, inBox } from './closed-network.js'

closedNetwork(import.meta.url, it)

describe('Codex subscription admission before dispatch', () => {
  let root: string, bin: string, started: string
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-probe-abort-'))
    bin = join(root, 'codex.cjs')
    started = join(root, 'app-server-started')
    // An app-server that starts and never acknowledges `initialize`; any other command would be an inference attempt.
    await writeFile(bin, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv[2]!=='app-server')process.exit(125);`
      + `fs.appendFileSync(${JSON.stringify(started)},process.pid+'\\n');process.stdin.resume();setInterval(()=>{},1000)\n`, { mode: 0o700 })
  })
  afterAll(async () => { await rm(root, { recursive: true, force: true }) })

  const admit = async (signal: AbortSignal, binary = bin): Promise<unknown> => {
    const config = loadConfig({ BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: binary, BRIDGE_TRACE: 'off', BRIDGE_SUBSCRIPTIONS_ONLY: '1' })
    const request = { model: 'codex/openai/probe-canary', messages: [{ role: 'user', content: 'must never run' }] } as unknown as ChatRequest
    await createNativeCatalog(config, new CodexBackend({ bin: binary, timeoutMs: 60_000 }).readCatalog, root).admit(request, 'codex', signal)
    return request.subscriptionAdmission!.check({ model: request.model, cwd: root, env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: join(root, '.codex') }, flags: [], executor: 'host' })
      .then(() => { throw new Error('the hung probe admitted a subscription') }, (error: unknown) => error)
  }

  it.skipIf(inBox)('stops both unresponsive app servers and reports the timed out read without a credential refusal', async () => {
    await rm(started, { force: true })
    const failure = describeRunFailure(await admit(new AbortController().signal))
    expect(failure).toMatchObject({ type: 'timeout', provider_dispatch: 'not_started',
      message: 'Codex subscription probe timed out after 10 s at initialize' })
    expect(failure).not.toHaveProperty('fix')
    const pids = (await readFile(started, 'utf8')).trim().split('\n').map(Number)
    expect(pids).toHaveLength(2)
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  }, 40_000)

  it.skipIf(!inBox)('rechecks the actual Codex account after a cold start and stops on a signed-out account', async () => {
    const wrapper = join(root, 'cold-start')
    const codex = resolve('node_modules/.bin/codex')
    await access(codex)
    await mkdir(join(root, '.codex'), { recursive: true })
    await writeFile(join(root, '.codex/config.toml'), 'model_provider="openai"\ncli_auth_credentials_store="file"\n')
    await writeFile(wrapper, `#!/bin/sh
set -eu
test "$1" = app-server || exit 125
echo "$$" >> "$0.pids"
if test ! -e "$0.cold"; then touch "$0.cold"; exec sleep 60; fi
exec '${codex.replaceAll("'", "'\\''")}' "$@"
`, { mode: 0o700 })
    const failure = describeRunFailure(await admit(new AbortController().signal, wrapper))
    expect(failure).toMatchObject({ type: 'subscription_required', cause: 'not_authenticated', status: 403, provider_dispatch: 'not_started' })
    expect((await readFile(wrapper + '.pids', 'utf8')).trim().split('\n')).toHaveLength(2)
  }, 35_000)

  it.skipIf(inBox)('the caller request signal is a cancellation, distinguishable from the probe timeout', async () => {
    const controller = new AbortController()
    await rm(started, { force: true })
    const pending = admit(controller.signal)
    for (const deadline = Date.now() + 8_000; !await access(started).then(() => true, () => false);) {
      expect(Date.now()).toBeLessThan(deadline)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    controller.abort()
    const failure = describeRunFailure(await pending)
    expect(failure).toMatchObject({ type: 'aborted', provider_dispatch: 'not_started',
      message: "The caller's request signal cancelled codex subscription admission (AbortError: This operation was aborted)." })
    expect(failure.message).not.toContain('timeout')
    expect((await readFile(started, 'utf8')).trim().split('\n')).toHaveLength(1)
  }, 30_000)
})
