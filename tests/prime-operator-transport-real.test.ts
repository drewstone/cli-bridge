/**
 * prime-agent through a real Bridge listener on a host whose network is reached through an HTTP proxy, as a Tangle
 * sandbox's egress is: the model's host resolves nowhere, and only the proxy the Bridge's own environment names
 * reaches it. The Bridge starts prime-agent from an environment allowlist; without the host's proxy and CA settings
 * there every model call fails with "Connection error." (kind model_transport).
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

// The stand-in keeps prime-agent's own rules here; PRIME_BIN names a real one.
const bin = process.env.PRIME_BIN ?? fileURLToPath(new URL('./fixtures/prime-agent.mjs', import.meta.url))
const MODEL_ORIGIN = 'http://model.proxied.invalid'

describe('prime-agent behind the host\'s proxy', () => {
  const transport = ['HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'FIXTURE_PRIME_KEY']
  const saved = transport.map((name) => [name, process.env[name]] as const)
  const proxied: string[] = []
  let root: string, bridge: BridgeServer, proxy: Server
  beforeAll(async () => {
    // The host's egress: a forward proxy that is the only route to the model's host, and answers for it.
    proxy = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        if (!req.url?.startsWith(`${MODEL_ORIGIN}/`)) { res.writeHead(502).end(); return }
        proxied.push(`${req.method} ${req.url}`)
        const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
        const chunk = (delta: unknown, finish: string | null, usage?: unknown) => frame({ id: 'c', object: 'chat.completion.chunk', created: 0,
          model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })
        if (JSON.parse(body || '{}').stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 0, model: 'fixture-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(chunk({ role: 'assistant', content: 'OK' }, null) + chunk({}, 'stop', { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 })
          + 'data: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    root = await realpath(await mkdtemp(join(tmpdir(), 'prime-transport-')))
    const models = join(root, 'models.json')
    await writeFile(models, JSON.stringify({ providers: { fixture: { baseUrl: `${MODEL_ORIGIN}/v1`, api: 'openai-completions',
      apiKey: 'FIXTURE_PRIME_KEY', models: [{ id: 'fixture-model' }] } } }))
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    Object.assign(process.env, { HTTP_PROXY: url, http_proxy: url, NO_PROXY: 'localhost', no_proxy: 'localhost', FIXTURE_PRIME_KEY: 'fixture-key' })
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'prime', PRIME_BIN: bin,
      PRIME_MODELS_JSON: models, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close()
    await new Promise((resolve) => proxy?.close(resolve))
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  it('reaches its model through the proxy the Bridge\'s environment names', async () => {
    const cwd = join(root, 'work')
    await mkdir(cwd)
    const response = await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'prime/fixture/fixture-model', cwd, stream: false, messages: [{ role: 'user', content: 'Reply with exactly OK' }] }),
      signal: AbortSignal.timeout(180_000) })
    const body = await response.json() as Record<string, any>
    expect(response.status, JSON.stringify(body)).toBe(200)
    expect(body.choices[0].message.content).toContain('OK')
    expect(proxied).toContainEqual(expect.stringMatching(/^POST http:\/\/model\.proxied\.invalid\/v1\/chat\/completions/u))
  }, 240_000)
})
