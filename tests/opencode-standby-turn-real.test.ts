/**
 * A stateless OpenCode turn through the real bridge costs the model's time, not OpenCode's start.
 *
 * Every such turn started `opencode run`, which took 1.7 to 2.0 s to reach a model that answers in 2 ms (opencode
 * 1.19.6, Sandbox gate sandbox-938af1fa9f978674d38d09a52f4207f0). Now a turn also starts the server the next turn of
 * the same launch will use, and that turn's prompt reaches the model without waiting for OpenCode to start. The
 * server is one turn's own runner, so this file also holds it to what a fresh `opencode run` gives a turn: its own
 * output cap on the wire, a launch nobody else's turn can reach, the long-retry refusal, cancellation, and nothing
 * left behind. The model is a local scripted endpoint, so every time here is the runner's, not a provider's.
 *
 * Skipped when the binary is absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured against opencode 1.19.6.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { observeWarmServers } from './opencode-warm-servers.js'
import { loadConfig, startServer } from '../src/server.js'
import { pluginPackageReady } from '../src/backends/opencode-plugin-deps.js'
import { JSON_MODE_DIRECTIVE } from '../src/backends/types.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
const RETRY_AFTER_S = 4000

interface ModelCall { at: number; maxTokens: unknown; body: string }

function sse(chunks: unknown[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`
}

function chunk(delta: Record<string, unknown>, finish: string | null = null, usage?: { prompt_tokens: number; completion_tokens: number }): unknown {
  return {
    id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } } : {}),
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!ENABLED)('stateless opencode turns of one launch', () => {
  let server: Server
  let baseURL: string
  const calls: ModelCall[] = []
  /** Resolves when the runner that asked the hanging question drops its connection. */
  let hangClosed: Promise<void> = Promise.resolve()
  const scratch = mkdtempSync(join(tmpdir(), 'ocsb-'))
  const saved = { ...process.env }

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (data: Buffer) => { body += data.toString('utf8') })
      req.on('end', () => {
        const request = JSON.parse(body) as { max_tokens?: unknown; max_completion_tokens?: unknown; messages?: Array<{ role?: string }> }
        calls.push({ at: Date.now(), maxTokens: request.max_tokens ?? request.max_completion_tokens, body })
        if (body.includes('RETRY-LATER')) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_S) })
          res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Free usage exceeded.' } }))
          return
        }
        if (body.includes('HANG-HERE')) {
          // Never answered: the turn is cancelled while the model call is open.
          hangClosed = new Promise((resolve) => res.on('close', () => resolve()))
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(': waiting\n\n')
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const toolAnswered = request.messages?.some((message) => message.role === 'tool') === true
        if (body.includes('RUN-TOOL') && !toolAnswered) {
          res.end(sse([
            chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_echo', type: 'function',
              function: { name: 'bash', arguments: JSON.stringify({ command: 'echo standby-tool', description: 'Echo' }) } }] }),
            chunk({}, 'tool_calls', { prompt_tokens: 20, completion_tokens: 5 }),
          ]))
          return
        }
        res.end(sse([chunk({ role: 'assistant', content: toolAnswered ? '{"state":"finished"}' : 'OK' }), chunk({}, 'stop', { prompt_tokens: 11, completion_tokens: 2 })]))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    process.env.XDG_CONFIG_HOME = join(scratch, 'config')
    process.env.XDG_DATA_HOME = join(scratch, 'data')
    process.env.XDG_CACHE_HOME = join(scratch, 'cache')
    process.env.XDG_STATE_HOME = join(scratch, 'state')
    process.env.HOME = join(scratch, 'home')
    // Its own temporary directory, so what the bridge leaves there is this file's alone.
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

  it('reach the model without OpenCode\'s start after the first, each as its own capped, cancellable runner', async () => {
    const provider = 'standby'
    const key = 'key-standby'
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [provider]: { npm: '@ai-sdk/openai-compatible', name: provider, options: { baseURL, apiKey: key },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    const cwd = mkdtempSync(join(scratch, 'work-'))
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(scratch, 'bridge'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    // The request Braid's setup sends to check a route: a profile and an output cap, no session.
    const request = (content: string, cap = 256, extra: Record<string, unknown> = {}): RequestInit => ({
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: `opencode/${provider}/m`, cwd, max_tokens: cap, messages: [{ role: 'user', content }],
        agent_profile: { name: 'standby turn', harness: 'opencode', model: { default: `${provider}/m`, provider, maxTotalOutputTokens: cap } }, ...extra }),
    })
    /**
     * One turn: its answer, how long the prompt took to reach the model and the answer to arrive after that, and that
     * model call. A turn with no answer within 30 s ends with status 0.
     */
    const turn = async (content: string, cap = 256): Promise<{ status: number; text: string; reachMs: number; answeredMs: number; call: ModelCall | undefined }> => {
      const before = calls.length
      const sent = Date.now()
      let status = 0
      let text = 'no answer within 30 s'
      try {
        const response = await fetch(`${bridge.url}/v1/chat/completions`, { ...request(content, cap), signal: AbortSignal.timeout(30_000) })
        text = await response.text()
        status = response.status
      } catch {}
      const call = calls[before]
      return { status, text, reachMs: call ? call.at - sent : Number.POSITIVE_INFINITY, answeredMs: call ? Date.now() - call.at : Number.POSITIVE_INFINITY, call }
    }
    const leftovers = (): string[] => readdirSync(process.env.TMPDIR!).filter((name) => /^\.cli-bridge-(opencode-profile|ocs)-/u.test(name))
    const servers = observeWarmServers()
    try {
      // Setup lists the models first; that probe reads OpenCode's version and installs its plugin package.
      const models = await fetch(`${bridge.url}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
      expect(models.ok, await models.text()).toBe(true)
      const global = join(scratch, 'config', 'opencode')
      const deadline = Date.now() + 60_000
      while (!pluginPackageReady(global) && Date.now() < deadline) await pause(250)
      expect(pluginPackageReady(global)).toBe(true)

      // The first turn of a launch starts OpenCode, and the server the next turn will use. It answers when its own
      // runner is done, not when that server stops: started as the turn's process, it held the answer for 300 s.
      const first = await turn('Reply with exactly OK.')
      expect(first.status, first.text).toBe(200)
      expect(JSON.parse(first.text).choices[0].message.content).toBe('OK')
      expect(first.answeredMs, `the first turn answered ${first.answeredMs} ms after its model call`).toBeLessThan(5_000)
      // A different cap is a different launch: it never runs on the 256-token server that is waiting, so it starts
      // OpenCode too. The time it takes to reach the model is OpenCode's start on this host, with every cache warm.
      const fresh = await turn('Reply with exactly OK.', 128)
      expect(fresh.status, fresh.text).toBe(200)
      expect(fresh.call?.maxTokens).toBe(128)
      // A person reads the answer; the next turn's server starts meanwhile.
      const think = Math.max(4_000, fresh.reachMs * 2)
      await pause(think)

      const secondServer = servers.beforeSend()
      const second = await turn('Reply with exactly OK.')
      expect(second.status, second.text).toBe(200)
      const runners = new Set([secondServer()])
      const answer = JSON.parse(second.text) as { choices: Array<{ message: { content: string } }>; usage?: { completion_tokens?: number } }
      expect(answer.choices[0]!.message.content).toBe('OK')
      // The model's own receipt is this turn's usage, and the turn's cap is on its model request.
      expect(answer.usage?.completion_tokens).toBe(2)
      expect(second.call?.maxTokens).toBe(256)
      expect(second.reachMs, `the second turn of a launch reached the model after ${second.reachMs} ms; a turn that started OpenCode, after ${fresh.reachMs} ms`)
        .toBeLessThan(fresh.reachMs / 2)
      await pause(think)

      // A tool call and its outcome arrive through the same server, in a streamed answer.
      const toolServer = servers.beforeSend()
      const toolIndex = calls.length
      const tooled = await fetch(`${bridge.url}/v1/chat/completions`, request('RUN-TOOL then report state finished.', 256, {
        stream: true, response_format: { type: 'json_object' },
      }))
      const stream = await tooled.text()
      expect(tooled.status, stream).toBe(200)
      runners.add(toolServer())
      // The call carries OpenCode's part id, as under `opencode run` (extractToolUse), with the model's arguments.
      expect(stream).toContain('"name":"bash"')
      expect(stream).toContain('echo standby-tool')
      expect(stream).toContain('"output":"standby-tool\\n"')
      expect(stream).toContain('finished')
      // A server launched by plain chat must apply the new turn's format, including after a tool call.
      expect(second.call?.body).not.toContain(JSON_MODE_DIRECTIVE)
      expect(calls.slice(toolIndex).map(call => call.body.split(JSON_MODE_DIRECTIVE).length - 1)).toEqual([1, 1])

      await pause(think)

      // A provider's long retry wait ends the turn as it does under `opencode run`.
      const refusedServer = servers.beforeSend()
      const started = Date.now()
      const refused = await turn('RETRY-LATER')
      expect(refused.status, refused.text).toBe(502)
      expect(refused.call?.body).not.toContain(JSON_MODE_DIRECTIVE)
      runners.add(refusedServer())
      expect(refused.text).toContain('upstream_unavailable')
      expect(refused.text).toMatch(/wait \d+ s before retrying/u)
      expect(Date.now() - started).toBeLessThan(60_000)
      expect(refused.reachMs).toBeLessThan(fresh.reachMs / 2)
      await pause(think)

      // Cancelling the run stops the server: its open model call drops.
      const hangingServer = servers.beforeSend()
      const before = calls.length
      const hang = request('HANG-HERE', 256, { stream: true })
      const hanging = fetch(`${bridge.url}/v1/chat/completions`, { ...hang, headers: { ...hang.headers as Record<string, string>, 'x-run-id': 'standby-hang' } })
        .then((response) => response.text()).catch((error: unknown) => String(error))
      const arrive = Date.now() + 60_000
      while (calls.length === before && Date.now() < arrive) await pause(20)
      expect(calls.length, 'the hanging turn never reached the model').toBeGreaterThan(before)
      expect(calls[before]!.at - (arrive - 60_000), 'the hanging turn started OpenCode itself').toBeLessThan(fresh.reachMs / 2)
      const cancel = await fetch(`${bridge.url}/v1/runs/standby-hang/cancel?wait_ms=15000`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })
      expect(cancel.status, await cancel.text()).toBe(200)
      await expect(Promise.race([hangClosed.then(() => 'closed'), pause(20_000).then(() => 'still open')])).resolves.toBe('closed')
      await hanging
      runners.add(hangingServer())
      expect(runners.size).toBe(4)

      // The next turn is unaffected.
      const last = await turn('Reply with exactly OK.')
      expect(last.status, last.text).toBe(200)
      expect(JSON.parse(last.text).choices[0].message.content).toBe('OK')
    } finally {
      servers.close()
      await bridge.close()
    }
    // Closing the bridge stops the servers no turn claimed and removes their private directories.
    const gone = Date.now() + 20_000
    while (leftovers().length > 0 && Date.now() < gone) await pause(100)
    expect(leftovers()).toEqual([])
  }, 300_000)
})
