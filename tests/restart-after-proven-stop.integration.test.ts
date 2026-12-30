/**
 * A runner that is killed inside a turn while a command it had started runs on, through the real Bridge listener. The
 * command is in a session of its own, as Claude Code's are, and writes a line a second. Beside a second runner of the
 * same session it would do the same work twice, so no new runner may start while it lives.
 *
 * Once for each way the Bridge holds a runner's commands on Linux: a parent that outlives the runner, where the host
 * allows no cgroup, and a cgroup. The first is forced by refusing the cgroup. The second needs a cgroup that cannot
 * end what is in it, as on a host that is out of memory, so its cgroup is a stand-in; every process is real.
 *
 * The runner is a stand-in `codex app-server` that keeps its thread in a file. Each runner writes down that it started,
 * and says in its answer whether the command of the one before it still lived. No model is called.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeServer } from '../src/server.js'

const BEARER = 'restart-after-proven-stop'

const host = vi.hoisted(() => ({ holdsWith: 'parent' as 'parent' | 'cgroup', cgroupEnds: true, endCommand: () => {} }))

vi.mock('../src/executors/owned-cgroup.js', () => ({
  createOwnedCgroup: () => {
    if (host.holdsWith === 'parent') throw Object.assign(new Error('this host has no cgroup'), { code: 'ENOENT' })
    return {
      // The runner starts once /proc/self/cgroup names its cgroup. Every line there has a slash.
      name: '/',
      directory: '/',
      adopt: () => {},
      kill: async () => {
        if (!host.cgroupEnds) throw new Error('the cgroup still has tasks')
        host.endCommand()
      },
      populated: () => false,
      remove: () => {},
    }
  },
}))

const stub = String.raw`
const { spawn } = require('node:child_process')
const readline = require('node:readline')
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(2)
const file = (name) => join(__dirname, name)
const read = (path) => { try { return readFileSync(path, 'utf8') } catch { return '' } }
appendFileSync(file('starts'), Date.now() + '\n')
const stat = existsSync(file('command.pid')) ? read('/proc/' + read(file('command.pid')).trim() + '/stat') : ''
const before = stat === '' || stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z') ? 'ENDED' : 'RUNNING'
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const threadId = '019f3889-c05e-70c3-ae9f-000000000001'
let heard = JSON.parse(read(file('thread.json')) || '[]')
let turns = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'thread/start' || method === 'thread/resume') return send({ id, result: { thread: { id: threadId } } })
  if (method !== 'turn/start') return send({ id, result: {} })
  const turn = { id: 'turn-' + (++turns) }
  const text = params.input[0].text
  heard.push(text)
  writeFileSync(file('thread.json'), JSON.stringify(heard))
  send({ id, result: { turn } })
  const say = (delta) => send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta } })
  if (!text.startsWith('work')) {
    say('COMMAND ' + before + ' HEARD ' + heard.join(' | '))
    return send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
  }
  say('WORKING')
  spawn('/bin/sh', ['-c', 'echo $$ > "$1/command.pid"; while :; do echo tick >> "$1/lines"; sleep 1; done', 'sh', __dirname],
    { detached: true, stdio: 'ignore' }).unref()
  const started = setInterval(() => {
    if (!existsSync(file('lines'))) return
    clearInterval(started)
    // The parent the Bridge keeps above a runner, killed with it, as an operator's kill of the whole group does.
    if (text === 'work and lose the parent' && read('/proc/' + process.ppid + '/cmdline').includes('runner-parent')) process.kill(process.ppid, 'SIGKILL')
    process.kill(process.pid, 'SIGKILL')
  }, 20)
})
`

let root = '', bridge: BridgeServer

async function start(holdsWith: 'parent' | 'cgroup'): Promise<void> {
  host.holdsWith = holdsWith
  root = await realpath(await mkdtemp(join(tmpdir(), 'restart-after-proven-stop-')))
  await mkdir(join(root, 'codex-home'))
  // An empty Codex home: the turn reads no operator login.
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  await writeFile(join(root, 'codex.cjs'), `#!${process.execPath}\n${stub}`, { mode: 0o700 })
  // The Bridge decides once per process how it holds commands, so each way has its own copy of its modules.
  vi.resetModules()
  const { loadConfig, startServer } = await import('../src/server.js')
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: join(root, 'codex.cjs') }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
  const cwd = join(root, 'work')
  await mkdir(cwd)
  const created = await call('/v1/sessions', { id: 'lane', model: 'codex/gpt-6.2-astra', cwd, interaction_policy: 'unattended-allow' })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
}

const read = (name: string): string => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : ''
const starts = (): number[] => read('starts').trim().split('\n').map(Number)
const commandLives = (): boolean => {
  // No command yet has no number, and no signal may go to process 0: that is this test's own group.
  if (!/^\d+$/u.test(read('command.pid').trim())) return false
  try {
    const stat = readFileSync(`/proc/${read('command.pid').trim()}/stat`, 'utf8')
    return !stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')
  } catch { return false }
}
host.endCommand = () => { if (commandLives()) process.kill(Number(read('command.pid')), 'SIGKILL') }

afterEach(async () => {
  host.cgroupEnds = true
  host.endCommand()
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const post = async (run: string, message: string) =>
  await call('/v1/sessions/lane/turns', { message, run_id: run, execution_id: run })

/** Post one turn and wait for its end. */
async function turn(run: string, message: string): Promise<{ status: string; events: string }> {
  const admitted = await post(run, message)
  expect(admitted.status, await admitted.clone().text()).toBe(202)
  return await vi.waitFor(async () => {
    const { status, terminal } = await (await call(`/v1/runs/${run}`)).json() as { status: string; terminal: boolean }
    if (!terminal) throw new Error(`run ${run} is ${status}`)
    return { status, events: await (await call(`/v1/runs/${run}/events`)).text() }
  }, { timeout: 40_000, interval: 50 })
}

describe('held by a parent that outlives the runner', () => {
  it('ends what the killed runner had started, waits, and only then starts it again', async () => {
    await start('parent')
    const killed = await turn('killed', 'work')
    expect(killed.status, killed.events).toBe('done')
    expect(killed.events).toContain('runner_restarted')
    expect(killed.events).toContain('COMMAND ENDED HEARD work | Your process stopped unexpectedly')
    const [first, second, ...more] = starts()
    expect(more).toEqual([])
    expect(second! - first!).toBeGreaterThanOrEqual(2_000)
    const lines = read('lines')
    expect(lines).toContain('tick')
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(read('lines')).toBe(lines)
  }, 60_000)

  it('starts no runner when that parent was killed with it, and keeps the conversation', async () => {
    await start('parent')
    const killed = await turn('killed', 'work and lose the parent')
    expect(killed.status, killed.events).toBe('error')
    expect(killed.events).toContain('was not started again, because something it had started may still be running. Its conversation is kept')
    expect(starts()).toHaveLength(1)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const next = await turn('next', 'what did I say?')
    const lines = logged.mock.calls.map((line) => line.join(' '))
    logged.mockRestore()
    expect(next.status, next.events).toBe('done')
    expect(next.events).toContain('HEARD work and lose the parent | what did I say?')
    // Said once, in the turn that found it so, and in the Bridge's log.
    const said = 'The previous session was killed from outside. Commands it started may still be running.'
    expect(next.events.split(said)).toHaveLength(2)
    expect(lines.filter((line) => line.includes(said))).toEqual([expect.stringContaining('"lane"')])
    expect((await turn('later', 'and now?')).events).not.toContain(said)
  }, 60_000)
})

describe('held by a cgroup', () => {
  it('starts no runner while the cgroup still has a command in it, and goes on with the conversation after that', async () => {
    await start('cgroup')
    host.cgroupEnds = false
    const killed = await turn('killed', 'work')
    expect(starts(), 'a second runner started beside the command of the first').toHaveLength(1)
    expect(killed.status, killed.events).toBe('error')
    expect(killed.events).toContain('was not started again, because something it had started may still be running. Its conversation is kept')
    expect(commandLives()).toBe(true)

    const early = await post('early', 'what did I say?')
    expect([early.status, await early.text()]).toEqual([409, expect.stringContaining('something it had started is still running')])
    expect(starts()).toHaveLength(1)

    host.cgroupEnds = true
    const next = await turn('next', 'what did I say?')
    expect(next.status, next.events).toBe('done')
    expect(next.events).toContain('COMMAND ENDED HEARD work | what did I say?')
    expect(starts()).toHaveLength(2)
  }, 60_000)
})
