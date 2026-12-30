/**
 * Gemini CLI through a real Bridge listener, on a Gemini API route that refuses its key with HTTP 403 and then
 * answers, as the Router's scripted route refused it. The CLI states the refusal in its result event, exits with the
 * status mod 256 (147) and saves no session, so `--resume` of the turn's id would exit 42 ("No previous sessions found").
 */
import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const bin = process.env.GEMINI_BIN ?? spawnSync('sh', ['-c', 'command -v gemini'], { encoding: 'utf8' }).stdout.trim()

describe.skipIf(!bin)('Gemini CLI on a route that refuses it', () => {
  const saved = ['HOME', 'GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_CLI_TRUST_WORKSPACE'].map((name) => [name, process.env[name]] as const)
  let root: string, bridge: BridgeServer, route: Server, refuse = true
  beforeAll(async () => {
    route = createServer((req, res) => {
      req.resume().on('end', () => {
        if (refuse) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 403, message: 'the fixture route refuses this key', status: 'PERMISSION_DENIED' } }))
        } else if (req.url?.includes(':streamGenerateContent')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 } })}\r\n\r\n`)
        } else {
          res.writeHead(404).end('{}')
        }
      })
    })
    await new Promise<void>((resolve) => route.listen(0, '127.0.0.1', resolve))
    root = await realpath(await mkdtemp(join(tmpdir(), 'gemini-refused-')))
    await mkdir(join(root, 'home', '.gemini'), { recursive: true })
    await writeFile(join(root, 'home', '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }))
    Object.assign(process.env, { HOME: join(root, 'home'), GEMINI_API_KEY: 'fixture-key',
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${(route.address() as AddressInfo).port}` })
    delete process.env.GEMINI_CLI_TRUST_WORKSPACE
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'gemini', GEMINI_BIN: bin,
      BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close()
    await new Promise((resolve) => route?.close(resolve))
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  it('relays the refusal, and the session\'s next turn starts anew instead of resuming a session the CLI never saved', async () => {
    const cwd = join(root, 'work')
    await mkdir(cwd)
    const chat = async () => {
      const response = await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini/fixture-model', cwd, stream: false, session_id: 'refused-route',
          messages: [{ role: 'user', content: 'Reply with exactly OK' }] }), signal: AbortSignal.timeout(120_000) })
      return { status: response.status, body: await response.json() as Record<string, any> }
    }
    const refused = await chat()
    expect(refused.status).toBe(502)
    expect(refused.body.error.message).toMatch(/^gemini exited 147: .*the fixture route refuses this key/su)
    refuse = false
    const answered = await chat()
    expect(answered.status, JSON.stringify(answered.body)).toBe(200)
    expect(answered.body.choices[0].message.content).toContain('OK')
  }, 240_000)
})
