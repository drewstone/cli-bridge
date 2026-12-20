/**
 * A native session that fails to open reaches the caller as an error, through a real Bridge listener and the host
 * spawner: the agent's stderr and its own failure message (the shared drivers put up to 4,000 characters of raw
 * stderr into theirs) leave the Bridge only with their credential shapes removed. A synthetic ACP agent, served
 * as Qwen Code from its registry row, writes a bearer token and keys to stderr and fails `session/new` with a
 * message that carries them. No model is called.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'
import { publicCodexText } from '../src/backends/codex-diagnostics.js'

// Assembled at runtime so the fixture does not trip the repository's secret scanner.
const BEARER = ['bearer', 'secret', 'value', '0123456789'].join('-')
const KEY = ['sk', 'ant', 'abcdefghijklmnop0123'].join('-')
const TOKEN = ['tok', 'zzz999', 'qqq'].join('')

const agent = String.raw`
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('0.0.0-fixture'); process.exit(0) }
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stderr.write('Authorization: Bearer ${BEARER}\nusing key ${KEY}\n')
    return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  }
  if (message.method === 'session/new') {
    // A failure that carries what the agent read, as a driver's message carries raw stderr.
    return send({ id: message.id, error: { code: -32603, message: 'storage failed: Authorization: Bearer ${BEARER} api_key=${TOKEN}',
      data: { stderr: 'using key ${KEY}' } } })
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'method not found' } })
})
`

describe('a native session that fails to open', () => {
  let root: string, bridge: BridgeServer
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'native-redaction-')))
    await mkdir(join(root, 'bin'))
    const bin = join(root, 'bin', 'qwen.cjs')
    await writeFile(bin, `#!${process.execPath}\n${agent}`, { mode: 0o700 })
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'qwen-code',
      QWEN_BIN: bin, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }, 30_000)

  it('reports the failure and the stderr tail to the caller without the credentials either carried', async () => {
    const response = await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen-code', cwd: root, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(15_000) })
    const text = await response.text()
    expect(response.status, text).toBeGreaterThanOrEqual(500)
    // The failure is still the caller's to read: what failed, and that a credential was there.
    expect(text).toContain('could not open its session')
    expect(text).toContain('storage failed')
    expect(text).toContain('Bearer <redacted>')
    for (const secret of [BEARER, KEY, TOKEN, 'abcdefghijklmnop']) expect(text).not.toContain(secret)
  }, 30_000)
})

describe("Codex's public output", () => {
  it('ends before its telemetry subscriber lines, which name turns and threads', () => {
    const log = 'Error: config.toml is invalid\n2026-12-20T10:00:00.000Z  INFO turn{thread.id=th_1 turn.id=t_1 model=gpt}: session started\nmore\n'
    expect(publicCodexText(log)).toBe('Error: config.toml is invalid\n')
    expect(publicCodexText('plain failure\n')).toBe('plain failure\n')
  })
})
