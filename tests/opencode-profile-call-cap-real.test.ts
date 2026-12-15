/**
 * What an OpenCode turn with no request `max_tokens` does at its output cap: the profile names the cap, and a model
 * that reaches it before writing anything fails with the cause.
 *
 * Braid's turns carry a profile and no `max_tokens`, so OpenCode ran each model call at its own 32000 default. Through
 * Tangle Router, `fireworks/glm-5p3-flash` spent that on hidden reasoning alone: 6 of 18 Terminal-Bench turns of the
 * camera arm ended at 36,096 tokens (32000 plus the Router's 4096 reasoning headroom) with no answer, 2026-12-15, and
 * each was recorded as an unknown outcome. Here:
 *
 * - the profile's `model.maxTotalOutputTokens` reaches the wire on each path such a turn takes: a retained
 *   `opencode serve` (Braid's), the next session's server started before it existed, `opencode run`, and the standby
 *   server a stateless turn starts for the next one. A waiting server started with another cap never serves a turn,
 *   and a lower operator flag still wins;
 * - a turn whose last model call ended `length` with reasoning only fails `output_cap`, naming the cap, on a retained
 *   session and on `opencode run`, also after earlier calls ran a tool; one that wrote part of an answer first still
 *   ends `length`;
 * - the Router's `reasoning_budget_exhausted` error frame fails `output_cap` with the Router's own message.
 *
 * Real Bridge, real OpenCode, a local scripted model that records each request's `max_tokens`. Skipped when the
 * binary is absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured against opencode 1.19.6.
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
const FLAG = 'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX'
/** Braid's coding-agent profile value: the Router's published output ceiling for GLM-5.3 Flash. */
const PROFILE_CAP = 131_072
const PROVIDER = 'callcap'
const KEY = 'key-callcap'
/** Tangle Router's message for a stream that spent its output on hidden reasoning (lib/reasoning-starvation.ts). */
const ROUTER_STARVED = 'The model returned no content: it was truncated (finish_reason=length) before emitting a visible answer.'
  + ' The model spent 36000 tokens on hidden reasoning and had none left for the answer.'
  + ' This model reasons internally against the same token budget as its answer — increase max_tokens and retry.'

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`
}

function chunk(delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, unknown>): string {
  return frame({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}) })
}

/** The scripted model: what it answers depends on a marker in the prompt and whether a tool already answered. */
function answer(body: string, toolAnswered: boolean): string {
  const thinking = chunk({ role: 'assistant', reasoning_content: 'Weighing the tide tables against the harbor charts. ' })
  const spent = { prompt_tokens: 30, completion_tokens: 40, total_tokens: 70, completion_tokens_details: { reasoning_tokens: 40 } }
  if (body.includes('TOOL-THEN-CAP') && !toolAnswered) {
    return `${chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_tide', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'echo tide', description: 'Read the tide' }) } }] })}`
      + `${chunk({}, 'tool_calls', { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 })}data: [DONE]\n\n`
  }
  if (body.includes('REASON-ONLY') || body.includes('TOOL-THEN-CAP')) return `${thinking}${chunk({}, 'length', spent)}data: [DONE]\n\n`
  if (body.includes('PARTIAL-THEN-CAP')) {
    return `${chunk({ role: 'assistant', content: 'The harbor porpoise swims' })}${chunk({}, 'length', { prompt_tokens: 30, completion_tokens: 40, total_tokens: 70 })}data: [DONE]\n\n`
  }
  if (body.includes('STARVED')) {
    return `${thinking}${frame({ error: { message: ROUTER_STARVED, type: 'server_error', code: 'reasoning_budget_exhausted', generationId: 'gen-callcap' } })}data: [DONE]\n\n`
  }
  return `${chunk({ role: 'assistant', content: 'OK' })}${chunk({}, 'stop', { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 })}data: [DONE]\n\n`
}

describe.skipIf(!ENABLED)('an opencode turn with no max_tokens at its output cap', () => {
  let server: Server
  let baseURL: string
  let bridge: Awaited<ReturnType<typeof startServer>>
  const calls: Array<{ maxTokens: unknown; body: string }> = []
  const scratch = mkdtempSync(join(tmpdir(), 'ocpc-'))
  const saved = { ...process.env }
  let cwd: string

  const call = async (path: string, body?: unknown, timeoutMs = 60_000): Promise<Response> => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const profile = (cap: number) => ({ name: 'CLI Bridge · opencode · callcap/m', description: 'per-call output cap',
    harness: 'opencode', model: { default: `${PROVIDER}/m`, provider: PROVIDER, maxTotalOutputTokens: cap } })
  /** The distinct `max_tokens` of the model calls whose prompt carries this marker. */
  const wire = (marker: string): unknown[] => [...new Set(calls.filter((entry) => entry.body.includes(marker)).map((entry) => entry.maxTokens))]

  /** A retained session's first turn, as Braid sends it: the run's status and its canonical events. */
  const retained = async (id: string, message: string, waitMs = 60_000, policy = 'interactive'): Promise<{ status: string; events: string }> => {
    const created = await call('/v1/sessions', { id, model: `opencode/${PROVIDER}/m`, cwd, agent_profile: profile(PROFILE_CAP),
      interaction_policy: policy, metadata: { retainedIdempotencyKey: `environment-braid-${id}` } })
    expect(created.status, await created.text()).toBe(201)
    const runId = `${id}-run`
    const posted = await call(`/v1/sessions/${id}/turns`, { run_id: runId, execution_id: runId, turn_id: `${runId}-turn`,
      message: `${message} [${id}]`, interactions: { permission: true } })
    expect(posted.ok, await posted.text()).toBe(true)
    let status = `still running after ${waitMs} ms`
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      const run = JSON.parse(await (await call(`/v1/runs/${runId}`)).text()) as { terminal?: boolean; status?: string }
      if (run.terminal) { status = run.status ?? 'unknown'; break }
      await pause(25)
    }
    // The run is terminal, so its event stream replays to the terminal status.
    let events = ''
    const stop = new AbortController()
    const read = setTimeout(() => stop.abort(), 15_000)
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
    await call(`/v1/sessions/${id}/close`, {})
    return { status, events }
  }
  /** A stateless turn with no `max_tokens`, with or without a profile cap: its HTTP status and body. */
  const stateless = async (id: string, message: string, cap: number | null, waitMs = 60_000): Promise<{ status: number; text: string }> => {
    const response = await call('/v1/chat/completions', { model: `opencode/${PROVIDER}/m`, cwd,
      messages: [{ role: 'user', content: `${message} [${id}]` }], ...(cap === null ? {} : { agent_profile: profile(cap) }) }, waitMs)
    return { status: response.status, text: await response.text() }
  }
  /** The detail of the failed canonical status in a retained run's events, or undefined when the run did not fail. */
  const detail = (events: string): string | undefined => {
    for (const line of events.split('\n')) {
      if (!line.startsWith('data: ')) continue
      try {
        const envelope = JSON.parse(line.slice('data: '.length)) as { event?: { type?: string; status?: string; detail?: string } }
        if (envelope.event?.type === 'status' && envelope.event.status === 'failed') return envelope.event.detail ?? ''
      } catch {
        // Not an envelope.
      }
    }
    return undefined
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (data: Buffer) => { body += data.toString('utf8') })
      req.on('end', () => {
        const request = JSON.parse(body) as { max_tokens?: unknown; max_completion_tokens?: unknown; messages?: Array<{ role?: string }> }
        calls.push({ maxTokens: request.max_tokens ?? request.max_completion_tokens, body })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(answer(body, request.messages?.some((message) => message.role === 'tool') === true))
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
    delete process.env[FLAG]
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      // No title model call, so each turn makes only the calls its answer needs.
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
    // The models probe reads OpenCode's version and installs its plugin package, as Braid's launch does.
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

  it('runs every model call at the profile cap on each OpenCode launch path', async () => {
    const observed: Record<string, unknown[]> = {}
    const outcomes: Record<string, string> = {}
    const ok = 'Reply with exactly OK.'
    outcomes.retained = (await retained('retained-1', ok)).status
    observed.retained = wire('[retained-1]')
    // The next session of this launch runs on a server started for it after the first one began.
    await pause(5_000)
    outcomes.retainedNext = (await retained('retained-2', ok)).status
    observed.retainedNext = wire('[retained-2]')
    outcomes.run = String((await stateless('run-1', ok, PROFILE_CAP)).status)
    observed.run = wire('[run-1]')
    // The next turn of this launch is sent to the server the first one started.
    await pause(5_000)
    outcomes.standby = String((await stateless('standby-1', ok, PROFILE_CAP)).status)
    observed.standby = wire('[standby-1]')
    // A server waiting with the profile cap is not this launch's: its runner starts with its own cap.
    outcomes.otherCap = String((await stateless('other-cap-1', ok, 65_536)).status)
    observed.otherCap = wire('[other-cap-1]')
    process.env[FLAG] = '4096'
    try {
      // A lower operator flag wins, and the server waiting with the profile cap does not serve the turn.
      outcomes.operator = String((await stateless('operator-1', ok, PROFILE_CAP)).status)
      observed.operator = wire('[operator-1]')
    } finally {
      delete process.env[FLAG]
    }
    console.info(`[profile-call-cap] max_tokens on the wire: ${JSON.stringify(observed)}; outcomes ${JSON.stringify(outcomes)}`)
    expect(observed).toEqual({
      retained: [PROFILE_CAP],
      retainedNext: [PROFILE_CAP],
      run: [PROFILE_CAP],
      standby: [PROFILE_CAP],
      otherCap: [65_536],
      operator: [4096],
    })
    expect(outcomes).toEqual({ retained: 'done', retainedNext: 'done', run: '200', standby: '200', otherCap: '200', operator: '200' })
  }, 300_000)

  it('fails a turn whose model reached the cap before writing anything as output_cap, naming the cap', async () => {
    const session = await retained('capped-session', 'Think it over. REASON-ONLY')
    const run = await stateless('capped-run', 'Think it over. REASON-ONLY', null)
    const partial = await stateless('partial-run', 'Start the passage. PARTIAL-THEN-CAP', null)
    // A coding turn runs tools first; the call that reached the cap is a later one.
    const afterTool = await retained('tool-capped-session', 'Check the tide, then think. TOOL-THEN-CAP', 60_000, 'unattended-allow')
    const afterToolRun = await stateless('tool-capped-run', 'Check the tide, then think. TOOL-THEN-CAP', null)
    console.info(`[profile-call-cap] reasoning-only length: retained ${session.status} detail ${JSON.stringify(detail(session.events))}; `
      + `opencode run ${run.status} ${run.text.slice(0, 600)}; partial answer ${partial.status} ${partial.text.slice(0, 300)}; `
      + `after a tool: retained ${afterTool.status} detail ${JSON.stringify(detail(afterTool.events))}, opencode run ${afterToolRun.status} `
      + `${afterToolRun.text.slice(0, 300)} … ${afterToolRun.text.slice(-400)}; model calls after a tool: retained ${calls.filter((entry) => entry.body.includes('[tool-capped-session]')).length}, `
      + `opencode run ${calls.filter((entry) => entry.body.includes('[tool-capped-run]')).length}`)
    // Braid's retained session: the canonical status carries no type, so its detail starts with it.
    expect(detail(session.events)).toMatch(
      /^output_cap: the model reached its 131072-token output cap \(finish_reason=length\) before writing an answer; its last call spent \d+ tokens on reasoning/u)
    expect(session.status).toBe('error')
    // `opencode run` with no profile cap names the runner's default.
    expect(run.status).toBe(502)
    const failure = (JSON.parse(run.text) as { error: { type: string; message: string } }).error
    expect(failure.type).toBe('output_cap')
    expect(failure.message).toMatch(/^opencode: the model reached its 32000-token output cap \(finish_reason=length\) before writing an answer/u)
    // A turn that wrote part of its answer still ends truncated, not failed.
    expect(partial.status).toBe(200)
    const truncated = JSON.parse(partial.text) as { choices: Array<{ finish_reason: string; message: { content: string } }> }
    expect(truncated.choices[0]!.finish_reason).toBe('length')
    expect(truncated.choices[0]!.message.content).toContain('The harbor porpoise swims')
    // A tool call in an earlier model call does not make the capped last one an answer.
    expect(detail(afterTool.events)).toMatch(/^output_cap: the model reached its 131072-token output cap \(finish_reason=length\)/u)
    expect(afterTool.status).toBe('error')
    // A failure after output began keeps that output and carries its reason in the body.
    expect(afterToolRun.status).toBe(200)
    const afterToolBody = JSON.parse(afterToolRun.text) as {
      choices: Array<{ finish_reason: string; message: { tool_calls?: unknown[] } }>
      error?: { type: string; message: string }
    }
    expect(afterToolBody.choices[0]!.finish_reason).toBe('error')
    expect(afterToolBody.choices[0]!.message.tool_calls).toHaveLength(1)
    expect(afterToolBody.error?.type).toBe('output_cap')
    expect(afterToolBody.error?.message).toMatch(/^opencode: the model reached its 32000-token output cap \(finish_reason=length\)/u)
  }, 300_000)

  it('fails a turn the Router refused for a spent reasoning budget as output_cap, with the Router\'s message', async () => {
    // OpenCode may retry this error before it gives up, so each path gets the time its retries take.
    const [session, run] = await Promise.all([
      retained('starved-session', 'Think it over. STARVED', 150_000),
      stateless('starved-run', 'Think it over. STARVED', PROFILE_CAP, 150_000),
    ])
    // Each refused call OpenCode retried spent the reasoning again.
    const attempts = (marker: string): number => calls.filter((entry) => entry.body.includes(marker)).length
    console.info(`[profile-call-cap] reasoning_budget_exhausted: retained ${session.status} detail ${JSON.stringify(detail(session.events))}; `
      + `opencode run ${run.status} ${run.text.slice(0, 600)}; model calls: retained ${attempts('[starved-session]')}, `
      + `opencode run ${attempts('[starved-run]')}`)
    expect(detail(session.events)).toBe(`output_cap: ${ROUTER_STARVED}`)
    expect(session.status).toBe('error')
    expect(run.status).toBe(502)
    const failure = (JSON.parse(run.text) as { error: { type: string; message: string } }).error
    expect(failure.type).toBe('output_cap')
    expect(failure.message).toBe(`opencode: ${ROUTER_STARVED}`)
  }, 300_000)
})
