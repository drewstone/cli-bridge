/**
 * Continuing a session the runner started itself, through the real Bridge listener and real runner processes.
 * The runner stores are files in the layouts Claude Code 2.1.346 and Codex 0.177.4 write; the Claude process is a
 * stream-json stand-in that resumes from its transcript, the Codex process is tests/fixtures/codex-app-server.cjs,
 * which resumes from its rollout. No model is called.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'native-resume'
const CLAUDE = 'claude-code/anthropic/sonnet'
const CODEX = 'codex/tangle/canary-echo'
const CODEX_FIXTURE = join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs')
const OLDER = '11111111-1111-4111-8111-111111111111'
const NEWER = '22222222-2222-4222-8222-222222222222'
const ELSEWHERE = '33333333-3333-4333-8333-333333333333'
const THREAD = '019b0000-0000-7000-8000-000000000001'

// One retained process. Started with `--resume <id>` it recalls the first prompt of that transcript.
const claudeStub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
const argv = process.argv.slice(2)
fs.appendFileSync(path.join(process.cwd(), 'claude-launch.log'), JSON.stringify(argv) + '\n')
const resumed = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : null
let memory = null
if (resumed) {
  const projects = path.join(process.env.HOME, '.claude', 'projects')
  const file = fs.readdirSync(projects, { recursive: true }).map(String).find((name) => name.endsWith(resumed + '.jsonl'))
  if (!file) { console.error('No conversation found with session ID: ' + resumed); process.exit(1) }
  memory = JSON.parse(fs.readFileSync(path.join(projects, file), 'utf8').split('\n')[0]).message.content[0].text
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = resumed ?? argv[argv.indexOf('--session-id') + 1]
let n = 0
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet' })
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type !== 'user') return
  n += 1
  const text = 'you said ' + memory
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  emit({ type: 'assistant', uuid: 'a-' + n, message: { id: 'm-' + n, model: 'claude-sonnet', content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false,
    usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
})
`

type Json = Record<string, any>

describe('retained sessions: continuing a session the runner started itself', () => {
  let root: string, home: string, work: string, other: string
  let isolated: BridgeServer, user: BridgeServer
  let counter = 0
  const open: Array<[BridgeServer, string]> = []

  const put = async (path: string, records: Json[], day: number) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
    const at = new Date(Date.UTC(2026, 0, day))
    await utimes(path, at, at)
  }
  const claudeTranscript = (id: string, cwd: string, day: number, text: string): Json[] => {
    const timestamp = new Date(Date.UTC(2026, 0, day)).toISOString()
    return [
      { type: 'user', sessionId: id, cwd, uuid: `${id}-u1`, parentUuid: null, timestamp, isSidechain: false, userType: 'external', entrypoint: 'cli',
        version: '2.1.346', message: { role: 'user', content: [{ type: 'text', text }] } },
      { type: 'assistant', sessionId: id, cwd, uuid: `${id}-a1`, parentUuid: `${id}-u1`, timestamp, isSidechain: false, userType: 'external', version: '2.1.346',
        message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 1 } } },
    ]
  }

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'native-resume-')))
    home = join(root, 'home')
    work = join(root, 'work')
    other = join(root, 'other')
    for (const dir of [join(root, 'bin'), home, work, other]) await mkdir(dir)
    await writeFile(join(root, 'bin', 'claude.cjs'), `#!${process.execPath}\n${claudeStub}`, { mode: 0o700 })
    await writeFile(join(root, 'bin', 'codex'), `#!${process.execPath}\n${await readFile(CODEX_FIXTURE, 'utf8')}`, { mode: 0o700 })
    // What the runners left behind when the user ran them in a terminal.
    await put(join(home, '.claude', 'projects', 'work', `${OLDER}.jsonl`), claudeTranscript(OLDER, work, 1, 'the word is plum\nand a second line'), 1)
    await put(join(home, '.claude', 'projects', 'work', `${NEWER}.jsonl`), claudeTranscript(NEWER, work, 2,
      '<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>\n<command-args>42</command-args>'), 2)
    await put(join(home, '.claude', 'projects', 'other', `${ELSEWHERE}.jsonl`), claudeTranscript(ELSEWHERE, other, 3, 'another directory'), 3)
    await put(join(home, '.codex', 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${THREAD}.jsonl`), [
      { timestamp: '2026-01-01T00:00:00.000Z', type: 'session_meta', payload: { id: THREAD, timestamp: '2026-01-01T00:00:00.000Z', cwd: work, originator: 'codex_cli_rs', cli_version: '0.177.4', source: 'cli' } },
      // Codex 0.177.4 writes its own user-role records before the prompt the user typed.
      { timestamp: '2026-01-01T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>\nApproval policy is untrusted.' }] } },
      { timestamp: '2026-01-01T00:00:00.600Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${work}\n\n<INSTRUCTIONS>\nKeep answers short.\n</INSTRUCTIONS>` }] } },
      { timestamp: '2026-01-01T00:00:00.700Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <current_date>2026-01-01</current_date>\n</environment_context>' }] } },
      { timestamp: '2026-01-01T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'remember fig' }] } },
      { timestamp: '2026-01-01T00:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] } },
    ], 1)
    vi.stubEnv('HOME', home)
    vi.stubEnv('CODEX_HOME', join(home, '.codex'))
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
    vi.stubEnv('TANGLE_API_KEY', 'router-key-for-the-fixture')
    const start = async (name: string, extra: Record<string, string>) => await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_BACKENDS: 'claude,codex',
        CLAUDE_BIN: join(root, 'bin', 'claude.cjs'), CODEX_BIN: join(root, 'bin', 'codex'), BRIDGE_DATA_DIR: join(root, name), ...extra }), port: 0 },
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
  const listed = async (bridge: BridgeServer, query: Record<string, string>) => {
    const response = await call(bridge, `/v1/native-sessions?${new URLSearchParams(query)}`)
    return { status: response.status, body: await response.json() as Json }
  }
  const create = async (bridge: BridgeServer, model: string, cwd: string, extra: Json = {}) => {
    const id = `native-resume-${++counter}`
    const response = await call(bridge, '/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-allow', ...extra })
    const body = await response.json() as Json
    if (response.status < 300) open.push([bridge, id])
    return { id, status: response.status, body }
  }
  /** One turn: its canonical events until the terminal status, then its terminal snapshot and the reply text. */
  const turn = async (bridge: BridgeServer, id: string, message: string) => {
    const turnId = `${id}-turn-${++counter}`
    const response = await call(bridge, `/v1/sessions/${id}/turns`, { message, turn_id: turnId, run_id: `${turnId}-run`, execution_id: `${turnId}-execution` })
    const body = await response.json() as Json
    expect(response.status, JSON.stringify(body)).toBeLessThan(300)
    const runId = encodeURIComponent(String(body.run.id))
    const texts: string[] = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 45_000)
    try {
      const stream = await fetch(`${bridge.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal })
      const reader = stream.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      reading: for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          let event: Json
          try { event = JSON.parse(line.slice(5)) as Json } catch { continue }
          const inner = event.event ?? event
          if (inner.type === 'message.part.updated' && inner.part?.type === 'text') texts.push(String(inner.part.text))
          if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) break reading
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      clearTimeout(deadline)
      controller.abort()
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await (await call(bridge, `/v1/runs/${runId}`)).json() as Json
      if (snapshot.terminal) return { status: String(snapshot.status), text: texts.at(-1) ?? '', error: snapshot.error }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot`)
  }

  it('lists the runner\'s own sessions of a working directory, newest first, only on a single-user Bridge', async () => {
    const claude = await listed(user, { model: CLAUDE, cwd: work })
    expect(claude.status, JSON.stringify(claude.body)).toBe(200)
    expect(claude.body).toEqual({ object: 'list', data: [
      // A session that began with a command is titled with what the user typed.
      { id: NEWER, cwd: work, updated_at: '2026-01-02T00:00:00.000Z', title: '/review-pr 42' },
      { id: OLDER, cwd: work, updated_at: '2026-01-01T00:00:00.000Z', title: 'the word is plum' },
    ] })
    expect((await listed(user, { model: CLAUDE, cwd: work, limit: '1' })).body.data.map((row: Json) => row.id)).toEqual([NEWER])
    expect((await listed(user, { model: CLAUDE, cwd: other })).body.data.map((row: Json) => row.id)).toEqual([ELSEWHERE])
    expect((await listed(user, { model: CODEX, cwd: work })).body.data).toEqual([
      { id: THREAD, cwd: work, updated_at: '2026-01-01T00:00:00.000Z', title: 'remember fig' }])
    expect((await listed(user, { model: CODEX, cwd: other })).body.data).toEqual([])

    expect((await listed(user, { model: CLAUDE })).status).toBe(400)
    expect((await listed(user, { model: CLAUDE, cwd: 'relative/path' })).status).toBe(400)
    // These are the host user's conversations: a Bridge that isolates sessions from that user does not list them.
    const refused = await listed(isolated, { model: CLAUDE, cwd: work })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatchObject({ type: 'capability_denied' })
  }, 60_000)

  it('continues a Claude Code session the runner started, and the first turn recalls it', async () => {
    const session = await create(user, CLAUDE, work, { provider_options: { nativeSessionId: OLDER } })
    expect(session.status, JSON.stringify(session.body)).toBeLessThan(300)
    expect(session.body).toMatchObject({ host_configuration: 'user', internal_session_id: OLDER, turns: 0 })
    const first = await turn(user, session.id, 'what did I say?')
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'done', text: 'you said the word is plum\nand a second line' })
    expect((await turn(user, session.id, 'again')).status).toBe('done')
    // One process for both turns, started with --resume and no new session id.
    const launches = (await readFile(join(work, 'claude-launch.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[])
    expect(launches).toHaveLength(1)
    expect(launches[0]![launches[0]!.indexOf('--resume') + 1]).toBe(OLDER)
    expect(launches[0]).not.toContain('--session-id')
    expect(await (await call(user, `/v1/sessions/${session.id}`)).json()).toMatchObject({ internal_session_id: OLDER, turns: 2 })
  }, 60_000)

  it('continues a Codex thread the runner started', async () => {
    const session = await create(user, CODEX, work, { provider_options: { nativeSessionId: THREAD } })
    expect(session.status, JSON.stringify(session.body)).toBeLessThan(300)
    expect(session.body).toMatchObject({ internal_session_id: THREAD })
    expect(await turn(user, session.id, 'recall')).toMatchObject({ status: 'done', text: 'you said fig' })
    const requests = (await readFile(join(work, 'codex-fixture.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Json)
    expect(requests.find((entry) => entry.method === 'thread/resume')!.params).toMatchObject({ threadId: THREAD, cwd: work })
    expect(requests.some((entry) => entry.method === 'thread/start')).toBe(false)
  }, 60_000)

  it('refuses a session that is not the runner\'s for this directory, or not this user\'s to continue', async () => {
    const unknown = await create(user, CLAUDE, work, { provider_options: { nativeSessionId: '44444444-4444-4444-8444-444444444444' } })
    expect([unknown.status, unknown.body.error?.type]).toEqual([404, 'not_found_error'])
    // A runner resumes a session only from the directory it was started in.
    const elsewhere = await create(user, CLAUDE, work, { provider_options: { nativeSessionId: ELSEWHERE } })
    expect([elsewhere.status, elsewhere.body.error?.type]).toEqual([404, 'not_found_error'])
    const traversal = await create(user, CLAUDE, work, { provider_options: { nativeSessionId: '../other/secret' } })
    expect([traversal.status, traversal.body.error?.type]).toEqual([400, 'invalid_request_error'])
    const isolatedSession = await create(user, CLAUDE, work, { host_configuration: 'isolated', provider_options: { nativeSessionId: OLDER } })
    expect([isolatedSession.status, isolatedSession.body.error?.type]).toEqual([403, 'capability_denied'])
    const isolatedBridge = await create(isolated, CLAUDE, work, { provider_options: { nativeSessionId: OLDER } })
    expect([isolatedBridge.status, isolatedBridge.body.error?.type]).toEqual([403, 'capability_denied'])
    expect((await call(user, '/v1/sessions?limit=50')).status).toBe(200)
  }, 60_000)
})
