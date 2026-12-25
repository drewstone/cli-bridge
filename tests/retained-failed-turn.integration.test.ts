/**
 * A retained Codex session whose turn the runner failed, as it does at a usage limit, or whose turn was cancelled,
 * through the real Bridge listener. The stand-in is a `codex app-server` process that keeps its thread's messages in
 * its own Codex home, as Codex does, and answers each message with its process id and every message the thread holds,
 * so an answer shows whether the same thread, and the same process, went on. No model is called.
 *
 * The failed run stays `error` and the cancelled one `cancelled`. After a failure the runner reported, the same
 * process goes on. After the runner's process is gone, a new one reopens the thread by id: inside the same turn when the runner had begun to
 * answer it, else at the next message. A thread the runner no
 * longer has, and a runner that never answered, stay refused.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  nativeContextContinuationRequestDigest,
  nativeContextContinuationTurnDigest,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'retained-failed-turn'
const LIMIT = "You've hit your usage limit. Upgrade to Pro or try again at 7:56 PM."

const stub = String.raw`
const readline = require('node:readline')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(2)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
let threadId = '019f3889-c05e-70c3-ae9f-' + String(process.pid).padStart(12, '0')
const store = () => join(process.env.CODEX_HOME, 'thread-' + threadId + '.json')
let heard = []
let turns = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'thread/start') return send({ id, result: { thread: { id: threadId } } })
  if (method === 'thread/resume') {
    threadId = params.threadId
    if (!existsSync(store())) return send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + threadId } })
    heard = JSON.parse(readFileSync(store(), 'utf8'))
    const opened = setInterval(() => {
      if (existsSync(join(__dirname, 'keep-starting'))) return
      clearInterval(opened)
      send({ id, result: { thread: { id: threadId } } })
    }, 20)
    return
  }
  if (method !== 'turn/start') return send({ id, result: {} })
  const turn = { id: 'turn-' + (++turns) }
  const text = params.input[0].text
  heard.push(text)
  writeFileSync(store(), JSON.stringify(heard))
  send({ id, result: { turn } })
  setTimeout(() => {
    if (text === 'hold') return
    if (text === 'exit') return process.exit(1)
    if (text.startsWith('die') || heard.includes('die always')) {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta: 'HALF ' + process.pid } })
      if (text === 'die reporting it') send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error: { message: 'The CLI exited with code 137' } } } })
      return setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50)
    }
    if (text === 'limit') return send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error: { message: ${JSON.stringify(LIMIT)} } } } })
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta: 'PID ' + process.pid + ' HEARD ' + heard.join(' | ') } })
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
  }, 20)
})
`

type Session = {
  status: string
  run_id: string
  turns: number
  internal_session_id: string
  context_boundary: NativeContextBoundaryProof | null
}

let root: string, bridge: BridgeServer

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'retained-failed-turn-')))
  await mkdir(join(root, 'codex-home'))
  // An empty Codex home: the turn reads no operator login.
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  const bin = join(root, 'codex.cjs')
  await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
  await start()
}, 60_000)

const start = async (): Promise<void> => {
  const bin = join(root, 'codex.cjs')
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}

afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

const session = async (id: string): Promise<Session> => await (await call(`/v1/sessions/${id}`)).json() as Session

const opened: string[] = []
// Each open session holds one of the Bridge's four places for a runner.
afterEach(async () => {
  for (const id of opened.splice(0)) {
    const closed = await call(`/v1/sessions/${id}/close`, {})
    expect(closed.status, await closed.clone().text()).toBeLessThan(300)
  }
})

async function open(id: string): Promise<void> {
  const cwd = await mkdtemp(join(root, 'work-'))
  const created = await call('/v1/sessions', { id, model: 'codex/gpt-6.2-astra', cwd, interaction_policy: 'unattended-allow' })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
  opened.push(id)
}

const post = async (id: string, turn: string, message: string) =>
  await call(`/v1/sessions/${id}/turns`, { message, run_id: `${id}-${turn}`, execution_id: `${id}-${turn}` })

const ended = async (runId: string): Promise<{ status: string; events: string }> => {
  // A turn whose runner dies four times waits 14 s in all before it is started again.
  for (let attempt = 0; attempt < 800; attempt++) {
    const run = await (await call(`/v1/runs/${encodeURIComponent(runId)}`)).json() as { status: string; terminal: boolean }
    if (run.terminal) return { status: run.status, events: await (await call(`/v1/runs/${encodeURIComponent(runId)}/events`)).text() }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`run ${runId} did not end`)
}

/** Post one turn and wait for its end. */
const turn = async (id: string, name: string, message: string) => {
  const admitted = await post(id, name, message)
  expect(admitted.status, await admitted.clone().text()).toBe(202)
  return await ended(`${id}-${name}`)
}

it.each([
  { name: 'after an answered turn', before: ['remember heron'] },
  { name: 'when it was the first turn', before: [] },
])('continues the same thread after a turn failed at a usage limit, $name', async ({ before }) => {
  const id = `limit-${before.length}`
  await open(id)
  for (const [index, message] of before.entries()) expect((await turn(id, `before-${index}`, message)).status).toBe('done')
  const earlier = await session(id)

  const failed = await turn(id, 'failed', 'limit')
  expect(failed.status).toBe('error')
  expect(failed.events).toContain('try again at 7:56 PM')

  // The boundary belongs to the failed run, and is not the one the turn before it left.
  const after = await session(id)
  expect(after, JSON.stringify(after)).toMatchObject({ status: 'idle', run_id: `${id}-failed`, turns: before.length + 1,
    context_boundary: { runId: `${id}-failed`, executionId: `${id}-failed`, sessionId: id } })
  expect(after.context_boundary!.boundary).not.toEqual(earlier.context_boundary?.boundary)

  const next = await turn(id, 'next', 'what did I say?')
  expect(next.status, next.events).toBe('done')
  expect(next.events).toContain(`HEARD ${[...before, 'limit', 'what did I say?'].join(' | ')}`)
  const continued = await session(id)
  expect(continued.internal_session_id).toBe(after.internal_session_id)
  expect(continued.context_boundary).toMatchObject({ runId: `${id}-next` })
}, 60_000)

it('admits a native continuation of the failed run from its boundary', async () => {
  const id = 'limit-continue'
  await open(id)
  await turn(id, 'failed', 'limit')
  const expectedBoundary = (await session(id)).context_boundary!
  const { runId, provider, environmentId, sessionId, executionId, requestDigest } = expectedBoundary
  const next = { prompt: 'go on' }
  const material = { operationId: 'operation-after-limit', turnDigest: nativeContextContinuationTurnDigest(next),
    run: { runId, provider, environmentId, sessionId, executionId, requestDigest }, expectedBoundary }
  const response = await call(`/v1/sessions/${id}/continue`,
    { request: { ...material, requestDigest: nativeContextContinuationRequestDigest(material) }, turn: next })
  const body = await response.json() as { acknowledgement: { status: string }; result?: { text?: string } }
  expect(response.status, JSON.stringify(body)).toBe(200)
  expect(body.acknowledgement.status).toBe('accepted')
  expect(body.result?.text).toContain('HEARD limit | go on')
}, 60_000)

/** The files in which the runner keeps this session's thread. */
const threadFiles = async (id: string): Promise<string[]> => {
  const thread = `thread-${(await session(id)).internal_session_id}.json`
  return (await readdir(root, { recursive: true })).filter((path) => path.endsWith(thread)).map((path) => join(root, path))
}
/** Cancels a turn the runner took and never answers; its run ends `cancelled`. */
const cancelHeld = async (id: string): Promise<void> => {
  expect((await post(id, 'held', 'hold')).status).toBe(202)
  await vi.waitFor(async () => {
    const [thread] = await threadFiles(id)
    expect(thread && await readFile(thread, 'utf8')).toContain('"hold"')
  }, { timeout: 10_000, interval: 25 })
  const cancelled = await call(`/v1/runs/${id}-held/cancel`, {})
  expect(cancelled.status, await cancelled.clone().text()).toBeLessThan(300)
  expect((await ended(`${id}-held`)).status).toBe('cancelled')
}

const runnerPid = (events: string): number => Number(/PID (\d+) HEARD/u.exec(events)![1])
const gone = async (pid: number): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { process.kill(pid, 0) } catch { return }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`runner ${pid} did not exit`)
}

it.each([
  { how: 'exits during a turn', heard: ['remember heron', 'exit'], lose: async (id: string) => {
    expect((await turn(id, 'failed', 'exit')).status).toBe('error')
  } },
  { how: 'is killed between turns', heard: ['remember heron'], lose: async (_id: string, pid: number) => { process.kill(pid, 'SIGKILL') } },
  { how: 'ends with its Bridge', heard: ['remember heron'], lose: async () => { await bridge.close(); await start() } },
  { how: 'is stopped by a cancel during a turn', heard: ['remember heron', 'hold'], lose: async (id: string) => await cancelHeld(id) },
])('reopens the same thread in a new process after the runner $how', async ({ how, heard, lose }) => {
  const id = `reopen-${how.replaceAll(' ', '-')}`
  await open(id)
  const first = await turn(id, 'first', 'remember heron')
  const earlier = await session(id)
  await lose(id, runnerPid(first.events))
  await gone(runnerPid(first.events))
  const after = await session(id)
  expect(after, JSON.stringify(after)).toMatchObject({ status: 'idle', internal_session_id: earlier.internal_session_id,
    context_boundary: { runId: after.run_id, sessionId: id } })

  const next = await turn(id, 'next', 'what did I say?')
  expect(next.status, next.events).toBe('done')
  expect(next.events).toContain(`HEARD ${[...heard, 'what did I say?'].join(' | ')}`)
  expect(runnerPid(next.events)).not.toBe(runnerPid(first.events))
  expect(await session(id)).toMatchObject({ status: 'idle', internal_session_id: earlier.internal_session_id,
    context_boundary: { runId: `${id}-next` } })
}, 60_000)

it.each([
  { how: 'exited', run: 'failed', heard: 'exit', lose: async (id: string) => { await turn(id, 'failed', 'exit') } },
  { how: 'was stopped by a cancel', run: 'held', heard: 'hold', lose: async (id: string) => await cancelHeld(id) },
])('admits a native continuation of a run whose runner $how', async ({ run, heard, lose }) => {
  const id = `${heard}-continue`
  await open(id)
  await turn(id, 'first', 'remember heron')
  await lose(id)
  const expectedBoundary = (await session(id)).context_boundary!
  const { runId, provider, environmentId, sessionId, executionId, requestDigest } = expectedBoundary
  expect(runId).toBe(`${id}-${run}`)
  const next = { prompt: 'go on' }
  const material = { operationId: `operation-after-${heard}`, turnDigest: nativeContextContinuationTurnDigest(next),
    run: { runId, provider, environmentId, sessionId, executionId, requestDigest }, expectedBoundary }
  const response = await call(`/v1/sessions/${id}/continue`,
    { request: { ...material, requestDigest: nativeContextContinuationRequestDigest(material) }, turn: next })
  const body = await response.json() as { acknowledgement: { status: string }; result?: { text?: string } }
  expect(response.status, JSON.stringify(body)).toBe(200)
  expect(body.acknowledgement.status).toBe('accepted')
  expect(body.result?.text).toContain(`HEARD remember heron | ${heard} | go on`)
}, 60_000)

const texts = (events: string): { id: string; text: string }[] => [...events.matchAll(/^data: (.*)$/gmu)].flatMap(([, data]) => {
  const { event } = JSON.parse(data!) as { event?: { type: string; part?: { type: string; id: string; text: string } } }
  return event?.type === 'message.part.updated' && event.part?.type === 'text' ? [event.part] : []
})

it.each([
  { name: 'the first turn', message: 'die', before: [] },
  { name: 'a later turn', message: 'die', before: ['remember heron'] },
  { name: 'a turn whose failure was reported first', message: 'die reporting it', before: ['remember heron', 'and swan'] },
])('finishes $name in a new process when the runner is killed while it answers', async ({ message: dying, before }) => {
  const id = `die-${before.length}`
  await open(id)
  for (const message of before) await turn(id, `before-${message.length}`, message)
  // The new process does not finish starting until this file is gone.
  const keepStarting = join(root, 'keep-starting')
  await writeFile(keepStarting, '')
  expect((await post(id, 'killed', dying)).status).toBe(202)
  // Follow the live run until the runner has begun to answer.
  const live = (await call(`/v1/runs/${id}-killed/events`)).body!.pipeThrough(new TextDecoderStream())
  let seen = ''
  for await (const chunk of live) if ((seen += chunk).includes('HALF')) break
  // A message that arrives while the runner is starting again does not lose the session. It is refused as early at once,
  // or waits for the new runner and is then refused, or runs after the turn when that ended first.
  const early = post(id, 'early', 'and this')
  await new Promise((resolve) => setTimeout(resolve, 300))
  await rm(keepStarting)
  const answer = await early
  const ranAfter = answer.status === 202
  if (!ranAfter) expect([answer.status, await answer.text()]).toEqual([409, expect.stringContaining('active_run')])

  const killed = await ended(`${id}-killed`)
  expect(killed.status, killed.events).toBe('done')
  expect(killed.events).toContain('runner_restarted')
  const said = texts(killed.events)
  const half = said.find(({ text }) => text.startsWith('HALF'))!
  const rest = said.find(({ text }) => text.includes('HEARD'))!
  expect(rest.text).toContain(`HEARD ${[...before, dying, 'Your process stopped unexpectedly'].join(' | ')}`)
  expect(rest.text).not.toContain(`PID ${half.text.slice(5)} `)
  // The rest of the answer is its own part: it does not replace what the user already read.
  expect(rest.id).not.toBe(half.id)
  if (ranAfter) expect((await ended(`${id}-early`)).status).toBe('done')
  expect(await session(id)).toMatchObject({ status: 'idle', turns: before.length + (ranAfter ? 2 : 1),
    context_boundary: { runId: `${id}-${ranAfter ? 'early' : 'killed'}` } })

  const next = await turn(id, 'next', 'what did I say?')
  expect(next.status, next.events).toBe('done')
  expect(runnerPid(next.events)).toBe(Number(/PID (\d+)/u.exec(rest.text)![1]))
}, 60_000)

it('gives a turn up after three new processes died in it, and keeps the session', async () => {
  const id = 'die-always'
  await open(id)
  const failed = await turn(id, 'failed', 'die always')
  expect(failed.status, failed.events).toBe('error')
  expect(new Set(texts(failed.events).map(({ text }) => text)).size).toBe(4)
  expect(failed.events.match(/"status":"failed"/gu)).toHaveLength(1)
  expect(failed.events).toContain('Its conversation is kept: send a message and it carries on.')
  expect(await session(id)).toMatchObject({ status: 'idle', turns: 1, context_boundary: { runId: `${id}-failed` } })
}, 60_000)

it('refuses the next turn when the runner exited before it answered anything', async () => {
  const id = 'exit-first'
  await open(id)
  expect((await turn(id, 'failed', 'exit')).status).toBe('error')
  expect((await session(id)).status).toBe('unknown')
  const refused = await post(id, 'next', 'what did I say?')
  expect(refused.status, await refused.clone().text()).toBe(404)
}, 60_000)

it('gives a session up when the runner no longer has its thread', async () => {
  const id = 'thread-lost'
  await open(id)
  await turn(id, 'first', 'remember heron')
  await turn(id, 'failed', 'exit')
  const kept = await threadFiles(id)
  expect(kept).toHaveLength(1)
  await rm(kept[0]!)
  const refused = await post(id, 'next', 'what did I say?')
  expect(refused.status, await refused.clone().text()).toBeGreaterThanOrEqual(500)
  expect((await session(id)).status).toBe('unknown')
  expect((await post(id, 'again', 'what did I say?')).status).toBe(404)
}, 60_000)

it('refuses the next turn when the turn was cancelled before the runner answered anything', async () => {
  const id = 'cancelled-first'
  await open(id)
  await cancelHeld(id)
  const after = await session(id)
  expect(after.status).toBe('cancelled')
  expect(after.context_boundary?.runId).not.toBe(`${id}-held`)
  const refused = await post(id, 'next', 'what did I say?')
  expect(refused.status, await refused.clone().text()).toBe(409)
}, 60_000)
