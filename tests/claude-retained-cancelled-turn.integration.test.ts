/**
 * A retained Claude Code session whose turn is cancelled, through the real Bridge listener, the host executor and a
 * stream-json stand-in. Like Claude, the stand-in keeps its transcript on disk under the session id and reads it back
 * with `--resume`. Its hung turn is the hard case: it ignores the interrupt and SIGTERM, and so does a command it
 * started in a process group of its own. Each process writes down, as it starts, which earlier ones of the session
 * still live. No model is called.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-cancelled-turn'

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
const { spawn } = require('node:child_process')
if (process.argv.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0) }
const flag = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null
const file = (name) => path.join(process.cwd(), name)
const log = (name, text) => fs.appendFileSync(file(name), text + '\n')
const resumed = flag('--resume'), session = resumed ?? flag('--session-id')
const transcript = file('transcript-' + session + '.json')
if (resumed && !fs.existsSync(transcript)) { console.error('No conversation found with session ID: ' + resumed); process.exit(1) }
const heard = resumed ? JSON.parse(fs.readFileSync(transcript, 'utf8')) : []
const lives = (pid) => {
  try { process.kill(pid, 0) } catch { return false }
  try { return !/^\d+ \(.*\) Z/s.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')) } catch { return false }
}
const earlier = fs.existsSync(file('pids.log')) ? fs.readFileSync(file('pids.log'), 'utf8').trim().split('\n').map(Number) : []
log('starts.log', (resumed ? 'resumed' : 'new') + ', ' + earlier.filter(lives).length + ' of ' + earlier.length + ' earlier processes alive')
log('pids.log', process.pid)
process.on('SIGTERM', () => log('signals.log', 'SIGTERM ignored'))
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
let line = 0
const id = (prefix) => prefix + '-' + process.pid + '-' + (++line)
const say = (content) => emit({ type: 'assistant', uuid: id('a'), parent_tool_use_id: null, message: { id: id('m'), model: 'claude-sonnet', content, usage: { input_tokens: 2, output_tokens: 1 } } })
const finish = (text) => {
  // Claude streams its text as deltas (--include-partial-messages); the shared driver reads the text from them.
  emit({ type: 'stream_event', session_id: session, parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
  say([{ type: 'text', text }])
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0,
    model_usage_since_last_result: { main: { inputTokens: 2, outputTokens: 1 }, subagent: { inputTokens: 3, outputTokens: 4 } } })
}
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_response') {
    log('answers.log', message.response.request_id + ' ' + message.response.response.behavior)
    return emit({ type: 'control_response', response: { request_id: message.response.request_id } })
  }
  if (message.type !== 'user') return
  const text = String(message.message.content[0].text)
  heard.push(text)
  fs.writeFileSync(transcript, JSON.stringify(heard))
  for (const state of ['queued', 'started']) emit({ type: 'command_lifecycle', command_uuid: message.uuid, state })
  emit({ type: 'user', uuid: id('u'), parent_tool_use_id: null, message: { role: 'user', content: message.message.content } })
  if (text.startsWith('hold')) {
    const command = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("ready")'],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    command.stdout.once('data', () => { log('pids.log', command.pid); log('held.log', text) })
    return
  }
  finish('HEARD ' + heard.join(' | '))
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
  // A turn Claude starts by itself, outside any turn of the caller's, asks before it runs a command.
  if (text === 'wake later') setTimeout(() => emit({ type: 'control_request', request_id: 'own-turn',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo after' } } }), 200)
})
`

describe('retained Claude session: the turn after a cancelled one', () => {
  let root: string, bridge: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-cancelled-turn-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
  }, 60_000)
  afterAll(async () => {
    await bridge?.close()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const open: string[] = []
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })

  const session = async (policy: string | null = 'unattended-allow') => {
    const id = `cancelled-${++counter}`
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call('/v1/sessions', { id, model: 'claude-code/anthropic/sonnet', cwd, ...(policy === null ? {} : { interaction_policy: policy }) })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    open.push(id)
    return { id, cwd }
  }
  type Session = Awaited<ReturnType<typeof session>>
  const view = async ({ id }: Session) => await (await call(`/v1/sessions/${id}`)).json() as Record<string, any>
  const log = ({ cwd }: Session, name: string) => existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8').trim().split('\n') : []

  const post = async ({ id }: Session, message: string) => {
    const runId = `${id}-run-${++counter}`
    return { runId, response: await call(`/v1/sessions/${id}/turns`, { message, run_id: runId, execution_id: runId }) }
  }
  const ended = async (runId: string): Promise<{ status: string; text: string; usage?: unknown }> => {
    const status = await vi.waitFor(async () => {
      const run = await (await call(`/v1/runs/${runId}`)).json() as { status: string; terminal: boolean }
      expect(run.terminal).toBe(true)
      return run.status
    }, { timeout: 20_000, interval: 50 })
    const events = (await (await call(`/v1/runs/${runId}/events`)).text()).split('\n').filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)) as Record<string, any>).map((event) => event.event ?? event)
    const usage = events.map((event) => event.type === 'raw' ? event.event : event).find((event) => event?.type === 'usage')?.usage
    const text = events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text').map((event) => event.part.text).join('')
    return { status, text, ...(usage ? { usage } : {}) }
  }
  const turn = async (on: Session, message: string) => {
    const { runId, response } = await post(on, message)
    expect(response.status, await response.clone().text()).toBe(202)
    return await ended(runId)
  }
  /** Starts a turn that never answers and cancels it once its command runs; the cancelled run's id. */
  const cancelHeld = async (on: Session, message = 'hold') => {
    const { runId, response } = await post(on, message)
    expect(response.status, await response.clone().text()).toBe(202)
    await vi.waitFor(() => expect(log(on, 'held.log')).toContain(message), { timeout: 10_000, interval: 25 })
    const cancelled = await call(`/v1/runs/${runId}/cancel`, {})
    expect(cancelled.status, await cancelled.clone().text()).toBeLessThan(300)
    expect((await ended(runId)).status).toBe('cancelled')
    return runId
  }

  it('continues with its memory in a new process, which starts only when the old one and its command are gone', async () => {
    const on = await session()
    // The turn's own total, its subagent included, and only this turn's.
    const usage = { inputTokens: 5, outputTokens: 5 }
    expect(await turn(on, 'remember heron')).toEqual({ status: 'done', text: 'HEARD remember heron', usage })
    const runId = await cancelHeld(on)
    expect(await view(on)).toMatchObject({ status: 'idle', run_id: runId, turns: 2, context_boundary: { runId } })
    expect(await turn(on, 'what did I say?')).toEqual({ status: 'done', text: 'HEARD remember heron | hold | what did I say?', usage })
    expect(log(on, 'signals.log')).toEqual(['SIGTERM ignored'])
    expect(log(on, 'starts.log')).toEqual(['new, 0 of 0 earlier processes alive', 'resumed, 0 of 2 earlier processes alive'])
  }, 60_000)

  it('keeps its memory when the reopened turn is cancelled too, before Claude said anything in it', async () => {
    const on = await session()
    await turn(on, 'remember heron')
    await cancelHeld(on, 'hold once')
    await cancelHeld(on, 'hold twice')
    expect((await turn(on, 'what did I say?')).text).toBe('HEARD remember heron | hold once | hold twice | what did I say?')
    expect(log(on, 'starts.log').at(-1)).toBe('resumed, 0 of 4 earlier processes alive')
  }, 60_000)

  it('refuses the next turn when Claude had not answered anything in the session yet', async () => {
    const on = await session()
    await cancelHeld(on)
    expect((await view(on)).status).toBe('cancelled')
    expect((await post(on, 'what did I say?')).response.status).toBe(409)
    expect(log(on, 'starts.log')).toHaveLength(1)
  }, 60_000)

  // The shared Claude driver refuses these under every policy; `unattended-allow` joins here with the driver that grants them.
  it.each([
    { policy: 'unattended-deny', answer: 'deny' },
    { policy: null, answer: 'deny' },
  ])('answers a command of a turn Claude starts by itself in the reopened session with $answer under the session\'s policy $policy', async ({ policy, answer }) => {
    const on = await session(policy)
    await turn(on, 'remember heron')
    await cancelHeld(on)
    expect((await turn(on, 'wake later')).text).toBe('HEARD remember heron | hold | wake later')
    await vi.waitFor(() => expect(log(on, 'answers.log')).toEqual([`own-turn ${answer}`]), { timeout: 5_000, interval: 25 })
  }, 60_000)
})
