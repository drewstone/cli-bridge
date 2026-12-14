/**
 * Whose runner setup a retained session loads, through the real Bridge listener and each runner's recorded launch.
 *
 * Two Bridges run on loopback: one in the default isolated mode, one started with BRIDGE_HOST_CONFIGURATION=user.
 * The Claude process is a stream-json stand-in that writes its arguments and its auto-memory switch to the session's
 * working directory; the Codex process is tests/fixtures/codex-app-server.cjs, which logs its launch, its Codex home
 * and every request. No model is called. Covers the mode's refusal off loopback and under a jail floor, the refusal
 * of `user` by an isolated Bridge, and the launch of each runner in both modes with a caller MCP server beside the
 * user's own; each session view names the mode it got.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'host-configuration'
const CLAUDE = 'claude-code/anthropic/sonnet'
const CODEX = 'codex/tangle/canary-echo'
const CODEX_FIXTURE = join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs')

// One retained process: it records how it was launched, then answers each user message.
const claudeStub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
fs.writeFileSync(path.join(process.cwd(), 'claude-launch.json'), JSON.stringify({ argv: process.argv.slice(2),
  autoMemoryDisabled: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null }))
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = '00000000-0000-4000-8000-000000000511'
let n = 0
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet' })
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type !== 'user') return
  n += 1
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  emit({ type: 'assistant', uuid: 'a-' + n, message: { id: 'm-' + n, model: 'claude-sonnet', content: [{ type: 'text', text: 'OK' }] } })
  emit({ type: 'result', subtype: 'success', session_id: session, result: 'OK', is_error: false,
    usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
})
`

type Json = Record<string, any>

describe('retained sessions: the host user\'s configuration', () => {
  let root: string, userHome: string
  let isolated: BridgeServer, user: BridgeServer
  let counter = 0
  const open: Array<[BridgeServer, string]> = []

  const env = (extra: Record<string, string> = {}) => ({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
    BRIDGE_BACKENDS: 'claude,codex', CLAUDE_BIN: join(root, 'bin', 'claude.cjs'), CODEX_BIN: join(root, 'bin', 'codex'), ...extra })

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'host-configuration-')))
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'work'))
    await writeFile(join(root, 'bin', 'claude.cjs'), `#!${process.execPath}\n${claudeStub}`, { mode: 0o700 })
    await writeFile(join(root, 'bin', 'codex'), `#!${process.execPath}\n${await readFile(CODEX_FIXTURE, 'utf8')}`, { mode: 0o700 })
    // The user's own Codex home: one MCP server of theirs and their global memory file.
    userHome = join(root, 'codex-home')
    await mkdir(userHome)
    await writeFile(join(userHome, 'config.toml'), 'model = "gpt-user"\n\n[mcp_servers.operator]\ncommand = "operator-mcp"\n')
    await writeFile(join(userHome, 'AGENTS.md'), 'The user\'s own Codex memory.\n')
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
    vi.stubEnv('TANGLE_API_KEY', 'router-key-for-the-fixture')
    vi.stubEnv('CODEX_HOME', userHome)
    const start = async (name: string, extra: Record<string, string>) => await startServer({
      config: { ...loadConfig(env({ BRIDGE_DATA_DIR: join(root, name), ...extra })), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
    isolated = await start('state-isolated', {})
    user = await start('state-user', { BRIDGE_HOST_CONFIGURATION: 'user' })
  }, 60_000)
  afterEach(async () => {
    for (const [bridge, id] of open.splice(0)) await call(bridge, `/v1/sessions/${id}/close`, {})
  })
  afterAll(async () => {
    await isolated?.close()
    await user?.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (bridge: BridgeServer, path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const create = async (bridge: BridgeServer, model: string, extra: Json = {}) => {
    const id = `host-configuration-${++counter}`
    const cwd = await mkdtemp(join(root, 'work', 'session-'))
    const response = await call(bridge, '/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-allow', ...extra })
    const body = await response.json() as Json
    if (response.status < 300) open.push([bridge, id])
    return { id, cwd, status: response.status, body }
  }

  /** Run one turn to its terminal snapshot, so the runner has been launched and has answered. */
  const run = async (bridge: BridgeServer, id: string) => {
    const turnId = `${id}-turn-${++counter}`
    const response = await call(bridge, `/v1/sessions/${id}/turns`, { message: 'remember kiwi', turn_id: turnId, run_id: `${turnId}-run`, execution_id: `${turnId}-execution` })
    const body = await response.json() as Json
    expect(response.status, JSON.stringify(body)).toBeLessThan(300)
    for (let attempt = 0; attempt < 300; attempt++) {
      const snapshot = await (await call(bridge, `/v1/runs/${encodeURIComponent(String(body.run.id))}`)).json() as Json
      if (snapshot.terminal) return String(snapshot.status)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${String(body.run.id)} reported no terminal snapshot`)
  }

  const claudeLaunch = async (cwd: string) => JSON.parse(await readFile(join(cwd, 'claude-launch.json'), 'utf8')) as { argv: string[]; autoMemoryDisabled: string | null }
  const codexLog = async (cwd: string) => (await readFile(join(cwd, 'codex-fixture.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Json)
  const settingSources = (argv: string[]) => argv[argv.indexOf('--setting-sources') + 1]
  const callerMcp = { name: 'caller', mcp: { caller: { transport: 'stdio', command: process.execPath, args: [{ kind: 'public', value: '/nonexistent/mcp.cjs' }] } } }

  it('is refused off loopback and under a jail floor', async () => {
    expect(() => loadConfig(env({ BRIDGE_HOST: '0.0.0.0', BRIDGE_HOST_CONFIGURATION: 'user' }))).toThrow(/loopback/u)
    expect(() => loadConfig(env({ BRIDGE_HOST_CONFIGURATION: 'everything' }))).toThrow(/BRIDGE_HOST_CONFIGURATION/u)
    await expect(startServer({
      config: { ...loadConfig(env({ BRIDGE_DATA_DIR: join(root, 'state-jailed'), BRIDGE_HOST_CONFIGURATION: 'user' })), jailMode: 'fs-jail', port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })).rejects.toThrow(/BRIDGE_JAIL_MODE/u)
  })

  it('an isolated Bridge refuses a session that asks for the user\'s configuration', async () => {
    for (const model of [CLAUDE, CODEX]) {
      const refused = await create(isolated, model, { host_configuration: 'user' })
      expect(refused.status, JSON.stringify(refused.body)).toBe(403)
      expect(refused.body.error.code ?? refused.body.error.type).toBe('capability_denied')
    }
  })

  it('launches Claude Code without the user layer by default', async () => {
    const session = await create(isolated, CLAUDE)
    expect(session.body.host_configuration).toBe('isolated')
    expect(await run(isolated, session.id)).toBe('done')
    const launch = await claudeLaunch(session.cwd)
    expect(settingSources(launch.argv)).toBe('project,local')
    expect(launch.argv).toContain('--strict-mcp-config')
    expect(launch.autoMemoryDisabled).toBe('1')
  }, 60_000)

  it('launches Claude Code with the user\'s settings, MCP servers and auto-memory on a user Bridge', async () => {
    const session = await create(user, CLAUDE, { agent_profile: callerMcp })
    expect(session.status, JSON.stringify(session.body)).toBeLessThan(300)
    expect(session.body.host_configuration).toBe('user')
    expect(await run(user, session.id)).toBe('done')
    const launch = await claudeLaunch(session.cwd)
    // The user layer loads, the user's own MCP servers join the caller's set, and auto-memory stays on.
    expect(settingSources(launch.argv)).toBe('user,project,local')
    expect(launch.argv).not.toContain('--strict-mcp-config')
    expect(launch.argv).toContain('--mcp-config')
    expect(launch.autoMemoryDisabled).toBeNull()
    // Permission prompts still go to the caller: nothing is bypassed.
    expect(launch.argv).toContain('--permission-prompt-tool')
    expect(launch.argv).not.toContain('--dangerously-skip-permissions')
    expect((await (await call(user, `/v1/sessions/${session.id}`)).json() as Json).host_configuration).toBe('user')
  }, 60_000)

  it('keeps a session isolated on a user Bridge when the create says so', async () => {
    const session = await create(user, CLAUDE, { host_configuration: 'isolated' })
    expect(session.body.host_configuration).toBe('isolated')
    expect(await run(user, session.id)).toBe('done')
    const launch = await claudeLaunch(session.cwd)
    expect(settingSources(launch.argv)).toBe('project,local')
    expect(launch.argv).toContain('--strict-mcp-config')
    expect(launch.autoMemoryDisabled).toBe('1')
  }, 60_000)

  it('digests a create as the caller sent it: the mode a user Bridge applies is in the view, not in the digest', async () => {
    // What a provider sends: no `host_configuration`. It then checks the view's digest against the digest of its own request.
    const request = { id: `host-configuration-${++counter}`, model: CLAUDE, cwd: await mkdtemp(join(root, 'work', 'session-')) }
    const created = await call(user, '/v1/sessions', request)
    expect(created.status, await created.clone().text()).toBe(201)
    open.push([user, request.id])
    const sent = canonicalCandidateDigest({ ...request, interaction_policy: 'interactive' })
    expect(await created.json()).toMatchObject({ host_configuration: 'user', create_request_digest: sent })
    expect(await (await call(user, `/v1/sessions/${request.id}`)).json()).toMatchObject({ host_configuration: 'user', create_request_digest: sent })
    // A caller that names the mode has it in the digest of its own request.
    const named = { ...request, id: `host-configuration-${++counter}`, host_configuration: 'user' }
    const second = await call(user, '/v1/sessions', named)
    expect(second.status, await second.clone().text()).toBe(201)
    open.push([user, named.id])
    expect((await second.json() as Json).create_request_digest).toBe(canonicalCandidateDigest({ ...named, interaction_policy: 'interactive' }))
  })

  it('launches Codex on a private home without the user\'s MCP servers by default', async () => {
    const session = await create(isolated, CODEX, { agent_profile: callerMcp })
    expect(session.body.host_configuration).toBe('isolated')
    expect(await run(isolated, session.id)).toBe('done')
    const entries = await codexLog(session.cwd)
    const launch = entries.find((entry) => entry.launched)!
    expect(launch.codexHome).not.toBe(userHome)
    expect(launch.mcpServers).toEqual(['caller'])
    expect(entries.find((entry) => entry.method === 'thread/start')!.params.config).toBeUndefined()
  }, 60_000)

  it('launches Codex on the user\'s own home, with the caller\'s MCP server as a thread override, on a user Bridge', async () => {
    const session = await create(user, CODEX, { agent_profile: callerMcp })
    expect(session.status, JSON.stringify(session.body)).toBeLessThan(300)
    expect(session.body.host_configuration).toBe('user')
    expect(await run(user, session.id)).toBe('done')
    const entries = await codexLog(session.cwd)
    const launch = entries.find((entry) => entry.launched)!
    // The user's config.toml is read in place: their server is there, and the Bridge wrote nothing into it.
    expect(launch.codexHome).toBe(userHome)
    expect(launch.mcpServers).toEqual(['operator'])
    expect(await readFile(join(userHome, 'config.toml'), 'utf8')).not.toContain('caller')
    // A profile run turns Codex apps and plugins off; the user's own session keeps them.
    expect(launch.argv).not.toContain('features.plugins=false')
    const start = entries.find((entry) => entry.method === 'thread/start')!
    expect(start.params.config).toEqual({ 'mcp_servers.caller': { command: process.execPath, args: ['/nonexistent/mcp.cjs'] } })
    // Approvals still go to the caller.
    expect(start.params.approvalPolicy).toBe('untrusted')
    expect(launch.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox')
  }, 60_000)
})
