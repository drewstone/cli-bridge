/**
 * A retained OpenCode turn whose provider asks for a long wait fails with the provider's message, as `opencode run`
 * does, and the session stays usable.
 *
 * On 2026-12-15 Tangle Router refused every `fireworks/glm-5p3-flash` call once that model's daily budget was spent:
 * HTTP 429 with `Retry-After` set to the seconds until 00:00 UTC, about 38,000 s. OpenCode sleeps a refused call's
 * `retry-after` itself. In three Braid trials it logged the refusal and then slept: the retained session reported
 * `running` for 24 min until the trial's 40-minute timeout killed the turn. The `opencode run` path already ends such a
 * turn `upstream_unavailable` once the wait passes the Bridge's retry-wait limit (60 s).
 *
 * Here a local model answers a marked prompt with that 429. The turn must fail within the limit's order of time, its
 * detail naming the type, the provider's message, the wait and the reset time, and the session's next turn must run.
 *
 * Real Bridge, real OpenCode. Skipped when the binary is absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured
 * against opencode 1.19.6.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'
import { pluginPackageReady } from '../src/backends/opencode-plugin-deps.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
const PROVIDER = 'spent'
const KEY = 'key-spent'
/** The Router's wait at 13:30Z: the seconds until 00:00 UTC. */
const RETRY_AFTER_S = 38_000
/**
 * Tangle Router's refusal for a model whose daily budget is spent (lib/provider-spend-authorization.ts), as long as the
 * real one: with the wait and the reset appended it passes the Bridge's 512-character detail bound.
 */
const ROUTER_SPENT = 'The fireworks daily budget for glm-5p3-flash is reached, so this model goes to its next host. Part of it is held'
  + ' by 6 earlier requests whose provider usage never arrived; that hold is released when their usage arrives or at the'
  + ' daily reset. No other host serves this model for this account, and the account has no budget left on any host that'
  + ' could serve it today, so every call is refused until the reset. Retry after 00:00 UTC, or choose another model.'
/** How long the refused turn may take to fail: OpenCode's start, one refused call, and the Bridge's stop. */
const FAIL_WITHIN_MS = 45_000

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`
}

describe.skipIf(!ENABLED)('a retained opencode turn whose provider asks for a long wait', () => {
  let server: Server
  let bridge: Awaited<ReturnType<typeof startServer>>
  const calls: string[] = []
  const scratch = mkdtempSync(join(tmpdir(), 'ocrw-'))
  const saved = { ...process.env }
  let cwd: string

  const call = async (path: string, body?: unknown): Promise<Response> => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  })

  /** One turn on a retained session: the run's status, how long it took, and the failed status's detail. */
  const turn = async (id: string, runId: string, message: string, waitMs: number) => {
    const posted = await call(`/v1/sessions/${id}/turns`, { run_id: runId, execution_id: runId, turn_id: `${runId}-turn`,
      message, interactions: { permission: true } })
    expect(posted.ok, await posted.text()).toBe(true)
    const started = Date.now()
    let status = `still running after ${waitMs} ms`
    while (Date.now() - started < waitMs) {
      const run = JSON.parse(await (await call(`/v1/runs/${runId}`)).text()) as { terminal?: boolean; status?: string }
      if (run.terminal) { status = run.status ?? 'unknown'; break }
      await pause(100)
    }
    const elapsedMs = Date.now() - started
    // A terminal run's event stream replays to its terminal status.
    let events = ''
    const stop = new AbortController()
    const read = setTimeout(() => stop.abort(), 10_000)
    try {
      const response = await fetch(`${bridge.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${KEY}` }, signal: stop.signal })
      const decoder = new TextDecoder()
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        events += decoder.decode(bytes, { stream: true })
        if (/"status":"(?:failed|completed)"/u.test(events)) break
      }
    } catch {
      // What was read before the bound is the evidence.
    } finally {
      clearTimeout(read)
      stop.abort()
    }
    let detail: string | undefined
    for (const line of events.split('\n')) {
      if (!line.startsWith('data: ')) continue
      try {
        const envelope = JSON.parse(line.slice('data: '.length)) as { event?: { type?: string; status?: string; detail?: string } }
        if (envelope.event?.type === 'status' && envelope.event.status === 'failed') detail = envelope.event.detail ?? ''
      } catch {
        // Not an envelope.
      }
    }
    return { status, elapsedMs, detail }
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (data: Buffer) => { body += data.toString('utf8') })
      req.on('end', () => {
        calls.push(body)
        if (body.includes('SPENT-BUDGET')) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_S) })
          res.end(JSON.stringify({ error: { message: ROUTER_SPENT, type: 'rate_limit_error', code: 'provider_budget_exhausted' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`${frame({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] })}`
          + `${frame({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } })}data: [DONE]\n\n`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    process.env.XDG_CONFIG_HOME = join(scratch, 'config')
    process.env.XDG_DATA_HOME = join(scratch, 'data')
    process.env.XDG_CACHE_HOME = join(scratch, 'cache')
    process.env.XDG_STATE_HOME = join(scratch, 'state')
    process.env.HOME = join(scratch, 'home')
    process.env.TMPDIR = join(scratch, 't')
    mkdirSync(process.env.HOME, { recursive: true })
    mkdirSync(process.env.TMPDIR, { recursive: true })
    delete process.env.OPENCODE_STANDBY
    delete process.env.OPENCODE_RETRY_WAIT_MAX_MS
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [PROVIDER]: { npm: '@ai-sdk/openai-compatible', name: PROVIDER, options: { baseURL, apiKey: KEY },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    cwd = mkdtempSync(join(scratch, 'work-'))
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: KEY, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(scratch, 'bridge'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const models = await call('/v1/models')
    expect(models.ok, await models.text()).toBe(true)
    const global = join(scratch, 'config', 'opencode')
    const ready = Date.now() + 60_000
    while (!pluginPackageReady(global) && Date.now() < ready) await pause(250)
    expect(pluginPackageReady(global)).toBe(true)
  }, 120_000)

  afterAll(async () => {
    await bridge?.close()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  })

  it('fails the turn upstream_unavailable with the provider message, the wait and the reset, then runs the next turn', async () => {
    const id = 'spent-budget'
    const created = await call('/v1/sessions', { id, model: `opencode/${PROVIDER}/m`, cwd,
      interaction_policy: 'interactive', metadata: { retainedIdempotencyKey: `environment-braid-${id}` } })
    expect(created.status, await created.text()).toBe(201)
    const sent = Date.now()
    const refused = await turn(id, `${id}-run-1`, 'Plan the survey. SPENT-BUDGET', FAIL_WITHIN_MS * 2)
    const next = await turn(id, `${id}-run-2`, 'Say ok.', 60_000)
    await call(`/v1/sessions/${id}/close`, {})
    console.info(`[retained-retry-wait] ${JSON.stringify({ refused, next: { status: next.status, elapsedMs: next.elapsedMs },
      refusedCalls: calls.filter((body) => body.includes('SPENT-BUDGET')).length, calls: calls.length })}`)
    expect(refused.status).toBe('error')
    expect(refused.elapsedMs).toBeLessThan(FAIL_WITHIN_MS)
    // Braid's retained session: the canonical status carries no type, so its detail starts with it.
    expect(refused.detail).toMatch(/^upstream_unavailable: /u)
    expect(refused.detail).toContain('daily budget for glm-5p3-flash is reached')
    const wait = refused.detail?.match(/wait (\d+) s before retrying, reset at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/u)
    expect(wait, refused.detail).not.toBeNull()
    expect(Math.abs(Number(wait?.[1]) - RETRY_AFTER_S)).toBeLessThan(120)
    expect(Date.parse(wait?.[2] ?? '')).toBeGreaterThanOrEqual(sent + (RETRY_AFTER_S - 120) * 1000)
    // The Bridge ended the turn, not the session.
    expect(next.status).toBe('done')
  }, 240_000)
})
