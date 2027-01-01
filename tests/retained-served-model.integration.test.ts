/**
 * Which model answered in a kept-open session, through the real Bridge listener and a real runner process. Each turn of a
 * run names every model its runner says answered, once, as `provider_models`: Claude's on each model call's record, Codex's
 * as the reroute on its stream and as the confirmed requested model on its JSON log. A subagent's model is not the run's,
 * and a runner that names none leaves it missing, whatever model was asked for. The stand-ins write the records of Claude
 * Code 2.1.346 and Codex 0.177.4; a turn's message lists what to write (`call:<model>`, `child:<model>`, ...). No model is
 * called.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StreamEvent } from '@tangle-network/agent-interface'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import { openNativeSession } from '../src/backends/live-session-native.js'
import { piNativeCapabilities } from '../src/backends/pi-native-start.js'
import { rowLaunch } from '../src/backends/wire-backend.js'
import { hostSpawner } from '../src/executors/host.js'
import type { Run } from '../src/runs/registry.js'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'
import { canonicalTurn, type NativeTurnInput } from '../src/sessions/retained/native-turn.js'

const BEARER = 'retained-served-model'

const claude = String.raw`
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = process.argv[process.argv.indexOf('--session-id') + 1]
let line = 0
const say = (model, text, parent, extra) => {
  if (!parent) emit({ type: 'stream_event', session_id: session, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
  emit({ type: 'assistant', uuid: 'a-' + (++line), session_id: session, parent_tool_use_id: parent ?? null, ...extra,
    message: { id: 'm-' + line, role: 'assistant', ...(model ? { model } : {}), content: [{ type: 'text', text }], usage: { input_tokens: 2, output_tokens: 1 } } })
}
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-configured', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_request')
    return emit({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], pid: process.pid } } })
  if (message.type !== 'user') return
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  for (const step of String(message.message.content[0].text).split(' ')) {
    const [what, model] = step.split(':')
    if (what === 'call') say(model, 'said ')
    if (what === 'child') say(model, 'child said', 'toolu_agent')
    if (what === 'notice') say('<synthetic>', 'a notice ')
    if (what === 'refused') say(model, 'API Error ', undefined, { isApiErrorMessage: true })
    if (what === 'unnamed') say(undefined, 'said ')
  }
  emit({ type: 'result', subtype: 'success', session_id: session, result: 'said', is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
})
`

const codex = String.raw`
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(2)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const threadId = '019f3889-c05e-70c3-ae9f-000000000002'
let turns = 0
const log = (model, turn, thread, change) => process.stderr.write(JSON.stringify({ timestamp: '2026-12-31T00:00:00.000000Z', level: 'INFO',
  fields: { message: 'server reported model ' + model + ' (matches requested model)' }, target: 'codex_core::session',
  spans: [{ name: 'session_loop' }, { name: 'turn', 'thread.id': thread, 'turn.id': turn, model }], ...change }) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, model: 'codex-configured', reasoningEffort: null } })
  if (method !== 'turn/start') return send({ id, result: {} })
  const turn = { id: 'turn-' + (++turns) }
  send({ id, result: { turn } })
  send({ method: 'turn/started', params: { threadId, turn: { ...turn, status: 'inProgress' } } })
  for (const step of params.input[0].text.split(' ')) {
    const [what, model] = step.split(':')
    const reroute = (thread, turnId = turn.id) => send({ method: 'model/rerouted', params: { threadId: thread, turnId, fromModel: 'codex-configured', toModel: model, reason: 'highRiskCyberActivity' } })
    if (what === 'call') log(model, turn.id, threadId)
    if (what === 'rerouted') reroute(threadId)
    if (what === 'child') { log(model, 'child-turn', 'thread-child'); reroute('thread-child') }
    if (what === 'stale') log(model, 'turn-of-before', threadId)
    if (what === 'late') reroute(threadId, 'turn-' + (turns - 1))
    if (what === 'after') setTimeout(() => reroute(threadId), 300)
    if (what === 'quoted') log(model, turn.id, threadId, { target: 'codex_core::tasks' })
  }
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta: 'said' } })
  // The log is a pipe of its own; Codex writes a call's line as its answer begins, long before the turn ends.
  setTimeout(() => send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }), 200)
})
`

const pi = String.raw`
const readline = require('node:readline')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, type, message } = JSON.parse(line)
  emit({ type: 'response', id, command: type, success: true, data: type === 'get_state' ? { sessionId: 'pi-session' } : {} })
  if (type !== 'prompt') return
  for (const step of message.split(' ')) {
    const said = { role: 'assistant', model: 'configured', ...(step.startsWith('call:') ? { responseModel: step.slice(5) } : {}), content: [{ type: 'text', text: 'said' }], stopReason: 'stop' }
    emit({ type: 'message_start', message: { ...said, content: [] } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'said' } })
    emit({ type: 'message_end', message: said })
    emit({ type: 'turn_end', message: said, toolResults: [] })
  }
  emit({ type: 'agent_end', messages: [] })
  emit({ type: 'agent_settled' })
})
`

type Envelope = { event?: StreamEvent }

let root: string, bridge: BridgeServer
let counter = 0
const opened: string[] = []

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'retained-served-model-')))
  await mkdir(join(root, 'codex-home'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  const bins = { claude: join(root, 'claude.cjs'), codex: join(root, 'codex.cjs') }
  await writeFile(bins.claude, `#!${process.execPath}\n${claude}`, { mode: 0o700 })
  await writeFile(bins.codex, `#!${process.execPath}\n${codex}`, { mode: 0o700 })
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude,codex', CLAUDE_BIN: bins.claude, CODEX_BIN: bins.codex }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}, 60_000)

afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

afterEach(async () => {
  for (const id of opened.splice(0)) await call(`/v1/sessions/${id}/close`, {})
})

const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

const open = async (model: string): Promise<string> => {
  const id = `served-model-${++counter}`
  const created = await call('/v1/sessions', { id, model, cwd: await mkdtemp(join(root, 'work-')), interaction_policy: 'unattended-allow' })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
  opened.push(id)
  return id
}

/** The `provider_models` of each event that carries one, in order. */
const named = (events: readonly (StreamEvent | undefined)[]): unknown[] => events.flatMap((event) => {
  const data = event?.type === 'raw' ? (event.event as { data?: { provider_models?: unknown } } | null)?.data : undefined
  return data?.provider_models === undefined ? [] : [data.provider_models]
})

/** One turn to its end, and the models its run named. */
const turn = async (id: string, message: string): Promise<unknown[]> => {
  const runId = `${id}-run-${++counter}`
  const started = await call(`/v1/sessions/${id}/turns`, { message, run_id: runId, execution_id: runId })
  expect(started.status, await started.clone().text()).toBe(202)
  await vi.waitFor(async () => {
    expect(await (await call(`/v1/runs/${runId}`)).json()).toMatchObject({ terminal: true, status: 'done' })
  }, { timeout: 20_000, interval: 50 })
  const stream = await (await call(`/v1/runs/${runId}/events`)).text()
  const events = stream.split('\n').filter((line) => line.startsWith('data: {')).map((line) => (JSON.parse(line.slice(6)) as Envelope).event)
  expect(events.some((event) => event?.type === 'message.part.updated'), stream).toBe(true)
  return named(events)
}

describe.each([
  { runner: 'Claude', route: 'claude-code/anthropic/sonnet', other: 'call' },
  { runner: 'Codex', route: 'codex/codex-configured', other: 'rerouted' },
])('a kept-open $runner session', ({ route, other }) => {
  it('names the one model that answered, once for all its calls', async () => {
    expect(await turn(await open(route), 'call:model-a call:model-a call:model-a')).toEqual([['model-a']])
  }, 60_000)

  it('names each model when it changes, between turns and within one', async () => {
    const id = await open(route)
    expect(await turn(id, 'call:model-a')).toEqual([['model-a']])
    expect(await turn(id, 'call:model-b')).toEqual([['model-b']])
    expect((await turn(id, `call:model-a ${other}:model-c`)).flat().sort()).toEqual(['model-a', 'model-c'])
  }, 60_000)

  it("leaves a subagent's other model out", async () => {
    expect(await turn(await open(route), 'call:model-a child:model-small')).toEqual([['model-a']])
  }, 60_000)

  it('names none when the runner names none', async () => {
    const id = await open(route)
    expect(await turn(id, 'unnamed')).toEqual([])
    expect(await turn(id, 'unnamed child:model-small')).toEqual([])
  }, 60_000)
})

it("does not take Claude's own notice or an API error for an answer", async () => {
  expect(await turn(await open('claude-code/anthropic/sonnet'), 'notice refused:model-a')).toEqual([])
}, 60_000)

it("does not take another turn's line of Codex's log, or another part's, for this turn's answer", async () => {
  expect(await turn(await open('codex/codex-configured'), 'stale:model-a quoted:model-b')).toEqual([])
}, 60_000)

it("does not name a switch of the turn before that arrives late, between the turns or within the next one", async () => {
  const id = await open('codex/codex-configured')
  expect(await turn(id, 'call:model-a after:model-b')).toEqual([['model-a']])
  await sleep(300)
  expect(await turn(id, 'late:model-c call:model-a')).toEqual([['model-a']])
}, 60_000)

it("names Pi's response model, and never the configured one beside it", async () => {
  await writeFile(join(root, 'pi.cjs'), pi)
  const native = await openNativeSession(rowLaunch(HARNESS_ROWS.pi, 'pi-rpc'),
    await hostSpawner(process.execPath, [join(root, 'pi.cjs')], { stdio: ['pipe', 'pipe', 'pipe'], cwd: root }),
    { name: 'pi', capabilities: piNativeCapabilities(), cwd: root, mcpServers: [], resumeSessionId: null, requestTimeoutMs: 10_000, cleanup: async () => {} })
  const ask = async (prompt: string): Promise<unknown[]> => {
    const events: StreamEvent[] = []
    for await (const { event } of canonicalTurn({
      native, prompt, run: { id: 'run-pi', signal: new AbortController().signal } as unknown as Run,
      sessionId: 'session-pi', backendName: 'pi', providerName: 'pi', environmentId: 'environment-pi', content: { next: 0 },
      interactions: {} as NativeTurnInput['interactions'], interactionPolicy: 'unattended-allow', answerInteraction: async () => {},
    })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'completed' })
    return named(events)
  }
  try {
    expect(await ask('call:model-a call:model-a')).toEqual([['model-a']])
    expect(await ask('call:model-b')).toEqual([['model-b']])
    expect(await ask('unnamed')).toEqual([])
  } finally {
    await native.close()
  }
}, 60_000)
