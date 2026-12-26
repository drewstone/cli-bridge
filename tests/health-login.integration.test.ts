/**
 * /health and a runner's login, through a real Bridge listener: a runner that answers `--version` and cannot serve because
 * it is signed out, or because its login has expired, is not reported ready. Claude Code and Codex are stand-ins that
 * answer their own status commands from files in the test's directory; nothing is signed in and no model is called.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

let root: string, bridge: BridgeServer
type Row = { name: string; state: string; version?: string; detail?: string }

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'health-login-')))
  const claude = join(root, 'claude'), codex = join(root, 'codex')
  await writeFile(claude, `#!${process.execPath}
const signedIn = require('node:fs').existsSync(${JSON.stringify(join(root, 'claude-login'))})
if (process.argv.includes('--version')) console.log('2.1.334 (Claude Code)')
else if (process.argv.includes('status')) { console.log(JSON.stringify({ loggedIn: signedIn, ...(signedIn ? { authMethod: 'claude.ai', apiProvider: 'firstParty' } : {}) })); process.exitCode = signedIn ? 0 : 1 }
else {
  const expired = require('node:fs').existsSync(${JSON.stringify(join(root, 'claude-code-expired'))})
  console.log(JSON.stringify({ type: 'result', subtype: expired ? 'error_during_execution' : 'success', session_id: require('node:crypto').randomUUID(),
    result: expired ? 'OAuth session expired. Please run /login' : 'answered', is_error: expired, usage: { input_tokens: 1, output_tokens: 1 } }))
  process.exitCode = expired ? 1 : 0
}
`, { mode: 0o700 })
  // Codex's status command keeps finding the stored login after OpenAI has stopped accepting it.
  await writeFile(codex, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('codex-cli 0.172.0')
else if (process.argv[2] === 'login') console.log('Logged in using ChatGPT')
else if (require('node:fs').existsSync(${JSON.stringify(join(root, 'codex-expired'))})) {
  console.error('Your access token could not be refreshed. Please log out and sign in again.')
  process.exitCode = 1
} else for (const event of [{ type: 'thread.started', thread_id: require('node:crypto').randomUUID() }, { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'answered' } },
  { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }]) console.log(JSON.stringify(event))
`, { mode: 0o700 })
  vi.stubEnv('HOME', root)
  // Codex's turn needs its folder; without it the turn fails before anything is refused.
  await mkdir(join(root, 'codex-home'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude-home'))
  vi.stubEnv('BRIDGE_HEALTH_PROBE_TIMEOUT_MS', '20000')
  for (const name of ['CODEX_TANGLE_ROUTER_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) vi.stubEnv(name, '')
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off', BRIDGE_DATA_DIR: join(root, 'state'),
      BRIDGE_BACKENDS: 'claude,codex', CLAUDE_BIN: claude, CODEX_BIN: codex }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}, 60_000)
afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const health = async (query: string, name: string) => {
  const response = await fetch(`${bridge.url}/health${query}`)
  const body = await response.json() as { status: string; backends: Row[] }
  return { code: response.status, row: body.backends.find((row) => row.name.startsWith(name))! }
}
const turn = async (model: string, own: object = {}) => (await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: 'hello' }], ...own }) })).status

it('does not call a signed-out runner ready, says how to sign in, and reports it ready once it is', async () => {
  const signedOut = { state: 'error', version: '2.1.334 (Claude Code)', detail: 'signed out; sign in with: claude auth login' }
  expect((await health('?ready=1', 'claude')).row).toMatchObject(signedOut)
  // Liveness repeats it and stays 200: a restart would sign nobody in.
  expect(await health('', 'claude')).toMatchObject({ code: 200, row: signedOut })
  expect((await health('', 'codex')).row.state).toBe('ready')
  await writeFile(join(root, 'claude-login'), '')
  expect((await health('?force=1', 'claude')).row.state).toBe('ready')
})

it.each([['codex', 'OPENAI_BASE_URL'], ['claude-code', 'ANTHROPIC_BASE_URL']])('does not call %s ready after a turn was refused as signed out, until a turn works', async (runner, endpoint) => {
  expect((await health('?force=1', runner)).row.state).toBe('ready')
  await writeFile(join(root, `${runner}-expired`), '')
  // A turn sent to the caller's own endpoint says nothing of this host's login.
  expect(await turn(runner, { env: { [endpoint]: 'https://models.example.com/v1' } })).toBe(502)
  expect((await health('', runner)).row.state).toBe('ready')
  expect(await turn(runner)).toBe(502)
  // Its status command still finds the stored login.
  for (const query of ['', '?force=1']) {
    const { row } = await health(query, runner)
    expect(row.state).toBe('error')
    expect(row.detail).toContain('was refused because it is signed out')
  }
  await rm(join(root, `${runner}-expired`))
  expect(await turn(runner)).toBe(200)
  expect((await health('', runner)).row.state).toBe('ready')
})
