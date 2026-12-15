/**
 * The first prompt on a new retained OpenCode session reaches the model without waiting for OpenCode to start.
 *
 * A retained session's `opencode serve` started with its first turn, so that turn's prompt waited for the server to
 * start, load its instance and provider catalog, and create its session. Braid creates the session when its composer
 * opens, seconds before the user's first prompt; the Bridge now starts and warms the server then, and the first turn
 * claims it. The model is a local scripted endpoint, so every time here is the runner's, not a provider's.
 *
 * Skipped when the binary is absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured against opencode 1.19.6.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'
import { pluginPackageReady } from '../src/backends/opencode-plugin-deps.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!ENABLED)('a new retained opencode session', () => {
  let server: Server
  let baseURL: string
  const calls: Array<{ at: number }> = []
  const scratch = mkdtempSync(join(tmpdir(), 'ocsp-'))
  const saved = { ...process.env }

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        calls.push({ at: Date.now() })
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
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  })

  it('takes its first prompt on a server started when the session was created', async () => {
    const provider = 'prestart'
    const key = 'key-prestart'
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [provider]: { npm: '@ai-sdk/openai-compatible', name: provider, options: { baseURL, apiKey: key },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    const cwd = mkdtempSync(join(scratch, 'work-'))
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_DATA_DIR: join(scratch, 'bridge'),
        BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const call = async (path: string, body?: unknown): Promise<Response> => await fetch(`${bridge.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    })
    const create = async (id: string): Promise<void> => {
      const created = await call('/v1/sessions', { id, model: `opencode/${provider}/m`, cwd,
        agent_profile: { name: 'session prestart', harness: 'opencode', model: { default: `${provider}/m`, provider } } })
      expect(created.status, await created.text()).toBe(201)
    }
    /** One turn on the session: how long its prompt took to reach the model, and the run's end. */
    const turn = async (id: string, runId: string): Promise<{ reachMs: number; status: string }> => {
      const before = calls.length
      const sent = Date.now()
      const posted = await call(`/v1/sessions/${id}/turns`, { run_id: runId, message: 'Reply with exactly OK.' })
      expect(posted.ok, await posted.text()).toBe(true)
      let status = 'running'
      const deadline = Date.now() + 60_000
      while (status === 'running' && Date.now() < deadline) {
        const run = await (await call(`/v1/runs/${runId}`)).json() as { terminal: boolean; status: string }
        status = run.terminal ? run.status : 'running'
        if (status === 'running') await pause(50)
      }
      const reached = calls[before]
      return { reachMs: reached ? reached.at - sent : Number.POSITIVE_INFINITY, status }
    }
    const leftovers = (): string[] => readdirSync(process.env.TMPDIR!).filter((name) => /^\.cli-bridge-(opencode-profile|ocs)-/u.test(name))
    try {
      // Setup lists the models first; that probe reads OpenCode's version and installs its plugin package.
      const models = await call('/v1/models')
      expect(models.ok, await models.text()).toBe(true)
      const global = join(scratch, 'config', 'opencode')
      const deadline = Date.now() + 60_000
      while (!pluginPackageReady(global) && Date.now() < deadline) await pause(250)
      expect(pluginPackageReady(global)).toBe(true)

      // A session whose runner starts with its first turn: the time its prompt takes to reach the model is OpenCode's
      // start, load and session on this host, with every cache warm.
      process.env.OPENCODE_STANDBY = 'off'
      await create('cold')
      delete process.env.OPENCODE_STANDBY
      await pause(4_000)
      const cold = await turn('cold', 'cold-1')
      expect(cold.status).toBe('done')

      // The caller writes the first turn while the server starts.
      await create('warm')
      await pause(Math.max(4_000, cold.reachMs * 2))
      const first = await turn('warm', 'warm-1')
      expect(first.status).toBe('done')
      expect(first.reachMs, `the first prompt on a new session reached the model after ${first.reachMs} ms; on a session whose runner started with that prompt, after ${cold.reachMs} ms`)
        .toBeLessThan(cold.reachMs / 2)
      // The session continues on the same server.
      const second = await turn('warm', 'warm-2')
      expect(second.status).toBe('done')
      expect(second.reachMs).toBeLessThan(cold.reachMs / 2)
    } finally {
      for (const id of ['cold', 'warm']) await call(`/v1/sessions/${id}/close`, {}).catch(() => {})
      await bridge.close()
    }
    // Closing the bridge stops every server and removes their private directories.
    const gone = Date.now() + 20_000
    while (leftovers().length > 0 && Date.now() < gone) await pause(100)
    expect(leftovers()).toEqual([])
  }, 240_000)
})
