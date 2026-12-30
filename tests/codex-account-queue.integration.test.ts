/**
 * Codex turns on one ChatGPT sign-in through a real Bridge listener, in its private Codex setup without a jail: a chat
 * left open, or still working, never holds up another turn, and turns that start as the account's token runs out refresh
 * it once. Codex is tests/fixtures/codex-app-server.cjs behind a wrapper that adds one `exec` turn and the account
 * refresh. The sign-in is made up and no model is called.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const HOUR = 3_600
let root: string, home: string, refreshes: string, bridge: BridgeServer
let counter = 0

const token = (seconds: number) => `made-up.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')}.token`
const signIn = (seconds: number) => writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
  tokens: { id_token: 'made-up', access_token: token(seconds), refresh_token: 'made-up', account_id: 'made-up' } }))

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'codex-account-queue-')))
  home = join(root, 'codex-home')
  refreshes = join(root, 'refreshes.log')
  await mkdir(home)
  await mkdir(join(root, 'work'))
  const bin = join(root, 'codex')
  await writeFile(bin, `#!${process.execPath}
if (process.argv[2] === 'exec') {
  for (const event of [{ type: 'thread.started', thread_id: require('node:crypto').randomUUID() }, { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'one-shot answered' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }]) console.log(JSON.stringify(event))
  process.exit(0)
}
if (process.argv.includes('--stdio')) {
  // The account refresh: slow enough that two at once would overlap.
  const fs = require('node:fs'), file = require('node:path').join(process.env.CODEX_HOME, 'auth.json')
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line)
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }))
    if (method !== 'account/read') return
    fs.appendFileSync(${JSON.stringify(refreshes)}, 'refresh\\n')
    setTimeout(() => {
      const auth = JSON.parse(fs.readFileSync(file, 'utf8'))
      auth.tokens.access_token = 'made-up.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000 })).toString('base64url') + '.token'
      fs.writeFileSync(file, JSON.stringify(auth))
      console.log(JSON.stringify({ id, result: {} }))
    }, 300)
  })
} else {
${await readFile(join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs'), 'utf8')}
}
`, { mode: 0o700 })
  vi.stubEnv('CODEX_HOME', home)
  for (const name of ['CODEX_TANGLE_ROUTER_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) vi.stubEnv(name, '')
  await signIn(240 * HOUR)
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off', BRIDGE_DATA_DIR: join(root, 'state'),
      BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}, 60_000)
beforeEach(async () => { await writeFile(refreshes, '') })
afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const call = async (path: string, body?: unknown) => {
  const response = await fetch(`${bridge.url}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() as Record<string, any> }
}
const status = async (runId: string) => (await call(`/v1/runs/${runId}`)).body.status as string
/** Starts a turn in a new session and returns its run id; the session stays open. */
const open = async (message: string) => {
  const id = `queue-${++counter}`, runId = `${id}-run`
  const created = await call('/v1/sessions', { id, model: 'codex', cwd: await mkdtemp(join(root, 'work', 'session-')), interaction_policy: 'unattended-allow' })
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
  // A turn that waits for the account answers this request only once it has it.
  const started = call(`/v1/sessions/${id}/turns`, { message, turn_id: `${id}-turn`, run_id: runId, execution_id: `${id}-execution` }).catch(() => undefined)
  return { id, runId, started }
}
const finished = (runId: string) => vi.waitFor(async () => { expect(await status(runId)).toBe('done') }, { timeout: 10_000, interval: 50 })
const close = ({ id }: { id: string }) => call(`/v1/sessions/${id}/close`, {})

it('answers a second chat, and a one-shot turn, while one chat sits open and another is still working', async () => {
  const idle = await open('hello')
  await finished(idle.runId)
  const working = await open('wait 60')
  try {
    await vi.waitFor(async () => { expect(await status(working.runId)).toBe('running') }, { timeout: 10_000 })
    const second = await open('hello again')
    await finished(second.runId)
    const oneShot = await call('/v1/chat/completions', { model: 'codex', stream: false, messages: [{ role: 'user', content: 'hello' }] })
    expect(oneShot.status, JSON.stringify(oneShot.body)).toBe(200)
    expect(oneShot.body.choices[0].message.content).toBe('one-shot answered')
    expect(await status(working.runId)).toBe('running')
    expect(await readFile(refreshes, 'utf8')).toBe('')
    await close(second)
  } finally {
    await call(`/v1/runs/${working.runId}/cancel?wait_ms=10000`, {})
    await close(working)
    await close(idle)
  }
}, 60_000)

it('refreshes a token that would run out during the turns once, however many start together', async () => {
  await signIn(HOUR)
  const chats = await Promise.all(['one', 'two', 'three'].map(open))
  await Promise.all(chats.map(({ runId }) => finished(runId)))
  expect(await readFile(refreshes, 'utf8')).toBe('refresh\n')
  // The account runs low again while the first chat is open: its next turn refreshes it.
  await signIn(HOUR)
  const [first] = chats
  await call(`/v1/sessions/${first!.id}/turns`, { message: 'later', turn_id: 'later-turn', run_id: 'later-run', execution_id: 'later-execution' })
  await finished('later-run')
  expect(await readFile(refreshes, 'utf8')).toBe('refresh\nrefresh\n')
  await Promise.all(chats.map(close))
}, 60_000)
