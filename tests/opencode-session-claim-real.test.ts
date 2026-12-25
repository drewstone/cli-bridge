/**
 * A new retained OpenCode session's first prompt reaches the model without waiting for OpenCode to start.
 *
 * Braid creates a retained session for each task, at the user's first send, so every task's first prompt waited for
 * that session's `opencode serve` to start, load its instance and catalog, and create its session: 1.15 to 1.3 s to
 * the model on the Sandbox gate host, against 23 to 41 ms for a prompt to a running server
 * (sandbox-938af1fa9f978674d38d09a52f4207f0). Now a new session of a launch the Bridge has seen claims a server
 * started for it before it existed: after the previous session of that launch started, or when a client listed the
 * models (Braid does at every launch). The waiting server holds no executor slot, so a session of another launch
 * still starts beside it on a Bridge whose slots are otherwise taken.
 *
 * Real Bridge, real OpenCode, a local scripted model, so every time here is the runner's. Skipped when the binary is
 * absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured against opencode 1.19.6.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { observeWarmServers } from './opencode-warm-servers.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
/** How long an unclaimed server waits here before it stops, so the test sees one stop and start again. It must outlast
 * another session's whole first turn: at 20 s, a busy host's server stopped before the next session could claim it. */
const TTL_MS = 60_000
/** How long one step may take on a busy host. The times this test compares are its own measurements. */
const STEP_MS = 180_000
/** How much longer than a later prompt a claimed server's first prompt may take to reach the model. */
const FIRST_PROMPT_EXTRA_MS = 250

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!ENABLED)('a new retained opencode session', () => {
  let server: Server
  let baseURL: string
  const calls: Array<{ at: number }> = []
  const scratch = mkdtempSync(join(tmpdir(), 'ocsc-'))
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
    // Read when the backend module loads, so before the import below.
    process.env.OPENCODE_STANDBY_TTL_MS = String(TTL_MS)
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

  it('takes its first prompt on a server started before it existed, which held no executor slot while it waited', async () => {
    const { loadConfig, startServer } = await import('../src/server.js')
    const { pluginPackageReady } = await import('../src/backends/opencode-plugin-deps.js')
    const provider = 'claim'
    const key = 'key-claim'
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [provider]: { npm: '@ai-sdk/openai-compatible', name: provider, options: { baseURL, apiKey: key },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    const cwd = mkdtempSync(join(scratch, 'work-'))
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_TRACE: 'off', BRIDGE_DATA_DIR: join(scratch, 'bridge'),
        BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN,
        // Two executor slots, on both executors: the scoped one where systemd-run works, the host one where it does not.
        BRIDGE_HOST_MAX_CONCURRENCY: '2', BRIDGE_HOST_ACQUIRE_DEADLINE_MS: '5000',
        CLI_BRIDGE_SCOPE_MAX_CONCURRENCY: '2', CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY: '0', CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS: '5000' }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const call = async (path: string, body?: unknown): Promise<Response> => await fetch(`${bridge.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(STEP_MS),
    })
    // The profile Braid sends with each task's session, and the per-session fields it adds.
    const profile = { name: 'CLI Bridge · opencode · claim/m', description: 'session claim', harness: 'opencode', model: { default: `${provider}/m`, provider } }
    const create = async (id: string, agentProfile: Record<string, unknown> = profile): Promise<void> => {
      const created = await call('/v1/sessions', { id, model: `opencode/${provider}/m`, cwd, agent_profile: agentProfile,
        interaction_policy: 'interactive', metadata: { retainedIdempotencyKey: `environment-braid-${id}` } })
      expect(created.status, await created.text()).toBe(201)
    }
    /** The session's first turn as Braid sends it: how long its prompt took to reach the model, and the run's end. */
    const turn = async (id: string, runId: string): Promise<{ reachMs: number; status: string; body: string }> => {
      const before = calls.length
      const sent = Date.now()
      const posted = await call(`/v1/sessions/${id}/turns`, { run_id: runId, execution_id: runId, turn_id: `${runId}-turn`,
        message: 'Reply with exactly OK.', interactions: { permission: true } })
      expect(posted.ok, await posted.text()).toBe(true)
      let status = `still running after ${STEP_MS / 1000} s`
      let body = ''
      const deadline = Date.now() + STEP_MS
      while (Date.now() < deadline) {
        body = await (await call(`/v1/runs/${runId}`)).text()
        const run = JSON.parse(body) as { terminal?: boolean; status?: string }
        if (run.terminal) { status = run.status ?? 'unknown'; break }
        await pause(25)
      }
      const reached = calls[before]
      return { reachMs: reached ? reached.at - sent : Number.POSITIVE_INFINITY, status, body }
    }
    const leftovers = (): string[] => readdirSync(process.env.TMPDIR!).filter((name) => /^\.cli-bridge-(opencode-profile|ocs)-/u.test(name))
    const servers = observeWarmServers()
    try {
      // Braid lists the models at launch; that probe reads OpenCode's version and installs its plugin package.
      const models = await call('/v1/models')
      expect(models.ok, await models.text()).toBe(true)
      const global = join(scratch, 'config', 'opencode')
      const deadline = Date.now() + STEP_MS
      while (!pluginPackageReady(global) && Date.now() < deadline) await pause(250)
      expect(pluginPackageReady(global)).toBe(true)

      // The first task of a launch the Bridge has not seen starts its own server. It stays open, holding a slot.
      const standby = servers.nextWarm()
      await create('task-1')
      const cold = await turn('task-1', 'task-1-run')
      expect(cold.status, cold.body).toBe('done')
      // The user reads the answer and types the next task; the server for the next session starts meanwhile. A loaded
      // host takes longer than any fixed pause, so wait for the server itself.
      await standby(STEP_MS)

      // A session of another launch takes the second slot: the waiting server holds none, or this turn would wait
      // 5 s and be refused.
      await create('other', { ...profile, name: 'another profile' })
      const other = await turn('other', 'other-run')
      expect(other.status, `a session of another launch, beside one open session and the waiting server: ${other.body}`).toBe('done')
      for (const id of ['other', 'task-1']) await call(`/v1/sessions/${id}/close`, {})

      // The next task's session claims the waiting server.
      await create('task-2')
      const firstServer = servers.beforeSend()
      const claimed = await turn('task-2', 'task-2-run')
      expect(claimed.status, claimed.body).toBe('done')
      const claimedSocket = firstServer()
      expect(claimed.reachMs, `the first prompt on a new session reached the model after ${claimed.reachMs} ms; on one that started its own server, after ${cold.reachMs} ms`)
        .toBeLessThan(cold.reachMs / 2)
      // The session goes on on the same server.
      const secondServer = servers.beforeSend()
      const again = await turn('task-2', 'task-2-run-2')
      expect(again.status, again.body).toBe('done')
      expect(secondServer()).toBe(claimedSocket)
      expect(again.reachMs).toBeLessThan(cold.reachMs / 2)
      await call('/v1/sessions/task-2/close', {})

      // The server started for the session after task-2 is never claimed: it stops after its idle time and removes
      // its private directories, as every closed session's server has.
      await pause(TTL_MS + 2_000)
      const idle = Date.now() + 10_000
      while (leftovers().length > 0 && Date.now() < idle) await pause(100)
      expect(leftovers(), 'an unclaimed server still runs after its idle time').toEqual([])

      // Braid launched again lists the models, and the server for a launch seen last starts again before the user's
      // first task.
      const restarted = servers.nextWarm()
      const relisted = await call('/v1/models')
      expect(relisted.ok).toBe(true)
      await restarted(STEP_MS)
      await create('task-3')
      const nextServer = servers.beforeSend()
      const relaunched = await turn('task-3', 'task-3-run')
      expect(relaunched.status, relaunched.body).toBe('done')
      const relistedSocket = nextServer()
      expect(relistedSocket).not.toBe(claimedSocket)
      expect(relaunched.reachMs, `after the models were listed again, the first prompt reached the model after ${relaunched.reachMs} ms`)
        .toBeLessThan(cold.reachMs / 2)
      const nextAgain = servers.beforeSend()
      const repeated = await turn('task-3', 'task-3-run-2')
      expect(repeated.status, repeated.body).toBe('done')
      expect(repeated.reachMs).toBeLessThan(cold.reachMs / 2)
      expect(nextAgain()).toBe(relistedSocket)
      console.info(`[session-claim] ms to model: own ${cold.reachMs}, claimed ${claimed.reachMs}/${again.reachMs}, relisted ${relaunched.reachMs}/${repeated.reachMs}`)
      // A claimed server is loaded for its first prompt (`warm`): that prompt costs little more than a later one on
      // the same server. Without the warm-up reads it cost 0.3 to 0.6 s more here.
      const extra = { claimed: claimed.reachMs - again.reachMs, relaunched: relaunched.reachMs - repeated.reachMs }
      expect(Math.max(extra.claimed, extra.relaunched),
        `ms a claimed server's first prompt took to the model beyond a later prompt on it: ${JSON.stringify(extra)}`)
        .toBeLessThan(FIRST_PROMPT_EXTRA_MS)
    } finally {
      servers.close()
      for (const id of ['task-1', 'other', 'task-2', 'task-3']) await call(`/v1/sessions/${id}/close`, {}).catch(() => {})
      await bridge.close()
    }
    // Closing the bridge stops every server and removes their private directories.
    const gone = Date.now() + 20_000
    while (leftovers().length > 0 && Date.now() < gone) await pause(100)
    expect(leftovers()).toEqual([])
  }, 300_000)
})
