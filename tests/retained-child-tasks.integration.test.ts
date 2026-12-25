/**
 * A retained session whose runner starts subagents, through the real Bridge listener and a real runner process. The
 * run's events must name the runner's own session, report each subagent as one child task, and keep its messages and
 * tool calls out of the run's own. The stand-ins write what Claude Code 2.1.346 and Codex 0.177.4 were measured to
 * write. No model is called.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'retained-child-tasks'
const CODEX_THREAD = '019f3889-c05e-70c3-ae9f-000000000001'

const claude = String.raw`
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = process.argv[process.argv.indexOf('--session-id') + 1]
let n = 0, line = 0, clock = Date.parse('2026-01-01T00:00:00.000Z')
const stamp = () => ({ uuid: 'line-' + (++line), session_id: session, written_at: new Date(clock += 1000).toISOString() })
const system = (subtype, fields) => emit({ type: 'system', subtype, ...fields, ...stamp() })
const say = (content, parent) => {
  for (const block of parent ? [] : content) if (block.type === 'text')
    emit({ type: 'stream_event', session_id: session, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text } } })
  emit({ type: 'assistant', uuid: 'a-' + (++line), parent_tool_use_id: parent ?? null, message: { id: 'm-' + line, model: 'claude-sonnet', content } })
}
const hear = (content, parent) => emit({ type: 'user', uuid: 'u-' + (++line), parent_tool_use_id: parent ?? null, message: { role: 'user', content } })
const finish = (text) => {
  say([{ type: 'text', text }])
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
}
const start = (task, call, description, extra) => system('task_started', { task_id: task, tool_use_id: call, description, subagent_type: 'general-purpose', is_backgrounded: false, spawn_depth: 1, task_type: 'local_agent', prompt: 'go', ...extra })
const end = (task, call, status, summary) => {
  system('task_updated', { task_id: task, patch: { status, end_time: clock + 500 } })
  system('task_notification', { task_id: task, tool_use_id: call, status: status === 'killed' ? 'stopped' : status, summary, usage: { total_tokens: 2598, tool_uses: 1, duration_ms: 843 } })
}
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_request') {
    return emit({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], pid: process.pid } } })
  }
  if (message.type !== 'user') return
  n += 1
  const text = String(message.message.content[0].text)
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  const call = 'toolu_agent_' + n, task = 'task-' + n
  if (text === 'delegate' || text === 'nested') {
    say([{ type: 'tool_use', id: call, name: 'Agent', input: { description: 'Run echo command', prompt: 'go', subagent_type: 'general-purpose' } }])
    start(task, call, 'Run echo command')
    hear([{ type: 'text', text: 'go' }], call)
    system('task_progress', { task_id: task, tool_use_id: call, description: 'Running Print test string', subagent_type: 'general-purpose', usage: { total_tokens: 14884, tool_uses: 1, duration_ms: 1097 }, last_tool_name: 'Bash' })
    say([{ type: 'tool_use', id: 'toolu_child_' + n, name: 'Bash', input: { command: 'echo child-output' } }], call)
    hear([{ type: 'tool_result', tool_use_id: 'toolu_child_' + n, content: 'child-output', is_error: false }], call)
    if (text === 'nested') {
      say([{ type: 'tool_use', id: 'toolu_inner_' + n, name: 'Agent', input: { description: 'Inner work', prompt: 'go' } }], call)
      start('inner-' + n, 'toolu_inner_' + n, 'Inner work', { spawn_depth: 2 })
      say([{ type: 'text', text: 'INNER-CHILD-TEXT' }], 'toolu_inner_' + n)
      end('inner-' + n, 'toolu_inner_' + n, 'failed', 'inner failed')
    }
    say([{ type: 'text', text: 'CHILD-TEXT' }], call)
    end(task, call, 'completed', 'child-output')
    hear([{ type: 'tool_result', tool_use_id: call, content: [{ type: 'text', text: 'child-output' }] }])
    finish('CHILD-SAID child-output')
  } else if (text === 'background') {
    say([{ type: 'tool_use', id: call, name: 'Agent', input: { description: 'Long watch', prompt: 'go', run_in_background: true } }])
    start('task-background', call, 'Long watch', { is_backgrounded: true })
    hear([{ type: 'tool_result', tool_use_id: call, content: 'started in background' }])
    finish('STARTED')
  } else if (text === 'later') {
    end('task-background', 'toolu_agent_' + (n - 1), 'killed', 'stopped by the user')
    finish('LATER')
  } else if (text === 'shell') {
    system('task_started', { task_id: 'shell-' + n, tool_use_id: call, description: 'sleep 100', is_backgrounded: true, task_type: 'local_bash' })
    system('task_notification', { task_id: 'shell-' + n, tool_use_id: call, status: 'completed', summary: 'done' })
    finish('SHELL')
  } else finish('RAN ' + text)
})
`

const codex = String.raw`
const readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(2)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const threadId = '${CODEX_THREAD}', child = 'thread-child'
let turns = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'thread/start') return send({ id, result: { thread: { id: threadId } } })
  if (method !== 'turn/start') return send({ id, result: {} })
  const turn = { id: 'turn-' + (++turns) }
  send({ id, result: { turn } })
  const item = (value) => send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: value } })
  const boundary = (status) => send({ method: status ? 'turn/completed' : 'turn/started', params: { threadId: child, turn: { id: 'child-turn', status: status ?? 'inProgress' } } })
  if (params.input[0].text === 'older') {
    item({ type: 'collabAgentToolCall', id: 'call-spawn', tool: 'spawnAgent', status: 'completed', prompt: 'write older.txt\nthen stop', model: 'stand-in', receiverThreadIds: [child + '-2'], agentsStates: { [child + '-2']: { status: 'pendingInit' } } })
    item({ type: 'collabAgentToolCall', id: 'call-wait', tool: 'wait', status: 'completed', receiverThreadIds: [child + '-2'], agentsStates: { [child + '-2']: { status: 'errored', message: 'refused' } } })
  } else {
    item({ type: 'subAgentActivity', id: 'activity-1', kind: 'started', agentThreadId: child, agentPath: '/root/writer', model: 'stand-in' })
    boundary()
    send({ method: 'item/agentMessage/delta', params: { threadId: child, turnId: 'child-turn', itemId: 'child-message', delta: 'CHILD-TEXT' } })
    boundary('completed')
  }
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'message-' + turns, delta: 'PARENT-SAID' } })
  send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
})
`

type Event = Record<string, any>

let root: string, bridge: BridgeServer
let counter = 0
const opened: string[] = []

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'retained-child-tasks-')))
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
  const id = `child-tasks-${++counter}`
  const cwd = await mkdtemp(join(root, 'work-'))
  const created = await call('/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-allow' })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
  opened.push(id)
  return id
}

/** One turn to its end: its canonical events, its text, and the tools and children it reported. */
const turn = async (id: string, message: string) => {
  const runId = `${id}-run-${++counter}`
  const started = await call(`/v1/sessions/${id}/turns`, { message, run_id: runId, execution_id: runId })
  expect(started.status, await started.clone().text()).toBe(202)
  for (let attempt = 0; attempt < 400; attempt++) {
    const run = await (await call(`/v1/runs/${runId}`)).json() as { status: string; terminal: boolean }
    if (run.terminal) {
      const stream = await (await call(`/v1/runs/${runId}/events`)).text()
      const events = stream.split('\n').filter((line) => line.startsWith('data: {')).map((line) => {
        const event = JSON.parse(line.slice(6)) as Event
        return (event.event ?? event) as Event
      })
      expect(run.status, stream).toBe('done')
      const parts = (type: string) => events.filter((event) => event.type === 'message.part.updated' && event.part?.type === type)
      return {
        events,
        text: String(parts('text').at(-1)?.part.text),
        tools: parts('tool').map((event) => `${event.part.tool}:${event.part.state?.status}`),
        children: events.filter((event) => event.type === 'child-task'),
        sessions: events.filter((event) => event.type === 'session.updated').map((event) => event.sessionId),
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`run ${runId} did not end`)
}

it('Claude: names the session, and reports a subagent as one child task with its work out of the run', async () => {
  const id = await open('claude-code/anthropic/sonnet')
  const { text, tools, children, sessions } = await turn(id, 'delegate')
  const { internal_session_id: native } = await (await call(`/v1/sessions/${id}`)).json() as { internal_session_id: string }
  expect(native).toBeTruthy()
  expect(sessions).toEqual([native])
  expect(text).toBe('CHILD-SAID child-output')
  expect(tools).toEqual(['Agent:pending', 'Agent:completed'])
  expect(children.map((event) => [event.childId, event.status])).toEqual([
    ['task-1', 'started'], ['task-1', 'running'], ['task-1', 'completed'], ['task-1', 'completed']])
  expect(new Set(children.map((event) => event.sourceEventId)).size).toBe(4)
  expect(children[0]).toMatchObject({ title: 'Run echo command', runner: 'claude-code', raw: { subagentType: 'general-purpose', toolCallId: 'toolu_agent_1' } })
  expect(children[1]).toMatchObject({ raw: { activity: 'Running Print test string', lastTool: 'Bash', totalTokens: 14884 } })
  expect(children[3]).toMatchObject({ raw: { summary: 'child-output', totalTokens: 2598 } })
}, 60_000)

it('Claude: names a nested subagent\'s parent, and ends a background one in the later turn that reports it', async () => {
  const id = await open('claude-code/anthropic/sonnet')
  const nested = await turn(id, 'nested')
  expect(nested.text).toBe('CHILD-SAID child-output')
  expect(nested.children.filter((event) => event.childId === 'inner-1').map((event) => [event.status, event.parentChildId, event.terminalReason])).toEqual([
    ['started', 'task-1', undefined], ['failed', 'task-1', 'failed'], ['failed', 'task-1', 'failed']])
  const first = await turn(id, 'background')
  expect(first.children.map((event) => [event.childId, event.status])).toEqual([['task-background', 'started']])
  const later = await turn(id, 'later')
  expect(later.children.map((event) => [event.childId, event.status, event.terminalReason])).toEqual([
    ['task-background', 'cancelled', 'killed'], ['task-background', 'cancelled', 'stopped']])
  expect(later.children[0]!.time.started).toBe(first.children[0]!.time.started)
  // A background shell is a task to Claude too, and no agent.
  expect((await turn(id, 'shell')).children).toEqual([])
}, 60_000)

it('Codex: names the thread, and reports a sub-agent in either of its two shapes', async () => {
  const id = await open('codex/gpt-6.2-astra')
  const ran = await turn(id, 'delegate')
  expect(ran.sessions).toEqual([CODEX_THREAD])
  expect(ran.text).toBe('PARENT-SAID')
  expect(ran.children.map((event) => [event.childId, event.status])).toEqual([
    ['thread-child', 'started'], ['thread-child', 'running'], ['thread-child', 'completed']])
  expect(ran.children[0]).toMatchObject({ title: 'writer', runner: 'codex', raw: { agentPath: '/root/writer', model: 'stand-in' } })
  const older = await turn(id, 'older')
  expect(older.children.map((event) => [event.childId, event.status, event.terminalReason])).toEqual([
    ['thread-child-2', 'started', undefined], ['thread-child-2', 'failed', 'errored']])
  expect(older.children[0]).toMatchObject({ title: 'write older.txt', raw: { tool: 'spawnAgent' } })
}, 60_000)
