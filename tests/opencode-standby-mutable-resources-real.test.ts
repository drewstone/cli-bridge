/**
 * No OpenCode server waits for a launch whose profile names a resource that admission fetches again for each request.
 *
 * A server started before its turn (a stateless turn's standby, or the server for a launch's next retained session)
 * materializes the profile's resources when it starts. A GitHub reference on a branch can resolve to new bytes by the
 * next request, which admission fetches, but a waiting server would still hold the old ones: Codex review on #539.
 * Such a launch now starts its own runner each time; a commit-pinned reference still gets a waiting server.
 *
 * Observed from outside: a waiting server keeps its private socket directory (`.cli-bridge-ocs-*`) in TMPDIR, and an
 * `opencode run` turn leaves none once it ends. Real Bridge, real OpenCode, a local scripted model, and a stand-in for
 * GitHub (this repository's LICENSE, on `main` and at a pinned commit): the real one answered 503 to two release checks
 * on 25 Dec 2026. Skipped when the binary is absent, and by
 * `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured against opencode 1.19.6.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'
import { pluginPackageReady } from '../src/backends/opencode-plugin-deps.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
const COMMIT = '0339d41af94006ceb268448e5710f34c7f4114df'

const real = globalThis.fetch
/** GitHub's answer for LICENSE on `main` and at COMMIT, and 404 for any other file. */
const github: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input)
  if (!url.startsWith('https://raw.githubusercontent.com/')) return await real(input, init)
  const known = [COMMIT, 'main'].some((ref) => url === `https://raw.githubusercontent.com/drewstone/cli-bridge/${ref}/LICENSE`)
  return known ? new Response(readFileSync('LICENSE')) : new Response('404: Not Found', { status: 404 })
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!ENABLED)('an opencode launch whose profile names a branch-tracking resource', () => {
  let server: Server
  let baseURL: string
  const scratch = mkdtempSync(join(tmpdir(), 'ocmr-'))
  const saved = { ...process.env }

  beforeAll(async () => {
    vi.stubGlobal('fetch', github)
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, number>) => `data: ${JSON.stringify({
          id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
        })}\n\n`
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`${chunk({ role: 'assistant', content: 'OK' })}${chunk({}, 'stop', { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 })}data: [DONE]\n\n`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    process.env.XDG_CONFIG_HOME = join(scratch, 'config')
    process.env.XDG_DATA_HOME = join(scratch, 'data')
    process.env.XDG_CACHE_HOME = join(scratch, 'cache')
    process.env.XDG_STATE_HOME = join(scratch, 'state')
    process.env.HOME = join(scratch, 'home')
    process.env.TMPDIR = join(scratch, 't')
    mkdirSync(process.env.HOME, { recursive: true })
    mkdirSync(process.env.TMPDIR, { recursive: true })
    delete process.env.OPENCODE_STANDBY
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  })

  it('gets no waiting server, for its next stateless turn or its next session, where a pinned one does', async () => {
    const provider = 'mutable'
    const key = 'key-mutable'
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [provider]: { npm: '@ai-sdk/openai-compatible', name: provider, options: { baseURL, apiKey: key },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    const cwd = mkdtempSync(join(scratch, 'work-'))
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_TRACE: 'off', BRIDGE_DATA_DIR: join(scratch, 'bridge'),
        BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const call = async (path: string, body?: unknown): Promise<Response> => await fetch(`${bridge.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(180_000),
    })
    const profile = (name: string, ref: string) => ({ name, harness: 'opencode', model: { default: `${provider}/m`, provider },
      resources: { instructions: { kind: 'github', repository: 'drewstone/cli-bridge', ref, path: 'LICENSE' } } })
    const pinned = profile('pinned resources', COMMIT)
    const branch = profile('branch resources', 'main')
    const stateless = async (agentProfile: unknown): Promise<void> => {
      const response = await call('/v1/chat/completions', { model: `opencode/${provider}/m`, cwd, agent_profile: agentProfile,
        messages: [{ role: 'user', content: 'Reply with exactly OK.' }] })
      const text = await response.text()
      expect(response.status, text).toBe(200)
    }
    const waiting = (): number => readdirSync(process.env.TMPDIR!).filter((name) => name.startsWith('.cli-bridge-ocs-')).length
    const settle = async (expected: number, ms: number): Promise<number> => {
      for (const end = Date.now() + ms; waiting() !== expected && Date.now() < end;) await pause(100)
      return waiting()
    }
    try {
      const models = await call('/v1/models')
      expect(models.ok, await models.text()).toBe(true)
      const global = join(scratch, 'config', 'opencode')
      for (const end = Date.now() + 60_000; !pluginPackageReady(global) && Date.now() < end;) await pause(250)
      expect(pluginPackageReady(global)).toBe(true)

      // A pinned reference: a server waits for the launch's next turn, which shows the observation works.
      await stateless(pinned)
      expect(await settle(1, 15_000), 'a server waits for the next turn of a launch whose resources are pinned').toBe(1)

      // A branch reference: its turn ends and no second server appears.
      await stateless(branch)
      await pause(6_000)
      const afterTurn = waiting()

      // A new session of that launch: its own server runs, and none starts for the next session.
      const created = await call('/v1/sessions', { id: 'branch-session', model: `opencode/${provider}/m`, cwd, agent_profile: branch })
      expect(created.status, await created.text()).toBe(201)
      const posted = await call('/v1/sessions/branch-session/turns', { run_id: 'branch-run', message: 'Reply with exactly OK.' })
      expect(posted.ok, await posted.text()).toBe(true)
      const run = await (await call('/v1/runs/branch-run?wait_ms=30000')).json() as { status?: string }
      expect(run.status).toBe('done')
      await pause(7_000)
      const afterSession = waiting()

      expect({ afterTurn, afterSession }, 'servers holding a socket directory: the pinned standby, then also the branch session\'s own')
        .toEqual({ afterTurn: 1, afterSession: 2 })
    } finally {
      await call('/v1/sessions/branch-session/close', {}).catch(() => {})
      await bridge.close()
    }
    const gone = Date.now() + 20_000
    while (waiting() > 0 && Date.now() < gone) await pause(100)
    expect(waiting()).toBe(0)
  }, 240_000)
})
