/**
 * Two runs of one prime session through a real Bridge listener. Each run starts prime's daemon
 * at its own socket, in a session of its own; a daemon left running after its run keeps the session's runtime lease,
 * and the session's next run is refused ("This session is currently open in another Rust build of Prime Agent").
 * The first run calls prime's Python tool, as the Conformance abort verb's turn does.
 */
import { spawnSync } from 'node:child_process'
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

/** prime-agent daemons still running on a socket under this test's tmpdir. */
function daemons(socketRoot: string): string[] {
  const listed = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' }).stdout.split('\n')
  return listed.filter((line) => line.includes('--mode daemon') && line.includes(socketRoot))
}

describe('one prime session across runs', () => {
  const saved = ['FIXTURE_PRIME_KEY', 'TMPDIR'].map((name) => [name, process.env[name]] as const)
  let root: string, bridge: BridgeServer, model: Server
  beforeAll(async () => {
    // A scripted OpenAI-wire model: a prompt naming python_repl calls it; its result, or anything else, gets an answer.
    model = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { messages?: Array<{ role: string; content: unknown }> }
        const last = body.messages?.at(-1)
        const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '')
        const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0,
          model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n`
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (last?.role === 'user' && text.includes('python_repl')) {
          res.end(frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function',
            function: { name: 'python_repl', arguments: JSON.stringify({ code: 'print(6 * 7)' }) } }] }, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n')
          return
        }
        res.end(frame({ role: 'assistant', content: last?.role === 'tool' ? 'ran' : 'OK' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    root = await realpath(await mkdtemp(join(tmpdir(), 'prime-lease-')))
    await mkdir(join(root, 'tmp'))
    const models = join(root, 'models.json')
    await writeFile(models, JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
      api: 'openai-completions', apiKey: 'FIXTURE_PRIME_KEY', models: [{ id: 'fixture-model' }] } } }))
    // The run sockets go under this test's own tmpdir, so its daemons are told apart from any other.
    Object.assign(process.env, { FIXTURE_PRIME_KEY: 'fixture-key', TMPDIR: join(root, 'tmp') })
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'prime', PRIME_BIN: bin,
      PRIME_MODELS_JSON: models, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close()
    await new Promise((resolve) => model?.close(resolve))
    for (const line of daemons(join(root, 'tmp'))) spawnSync('kill', ['-9', line.trim().split(/\s+/u)[0]!])
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  it('opens the session again after a run that called its tool, and leaves no daemon running', async () => {
    const cwd = join(root, 'work')
    await mkdir(cwd)
    const chat = async (content: string) => {
      const response = await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'prime/fixture/fixture-model', cwd, stream: false, session_id: 'prime-lease', messages: [{ role: 'user', content }] }),
        signal: AbortSignal.timeout(180_000) })
      return { status: response.status, body: await response.json() as Record<string, any> }
    }
    const first = await chat('Call the tool python_repl.')
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const second = await chat('Reply with OK.')
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(second.body.choices[0].message.content).toContain('OK')
    // A run's cleanup may finish just after its response; a daemon left past that is a leak.
    for (let waited = 0; waited < 20 && daemons(join(root, 'tmp')).length > 0; waited++) await new Promise((resolve) => setTimeout(resolve, 500))
    expect(daemons(join(root, 'tmp'))).toEqual([])
  }, 400_000)
})
