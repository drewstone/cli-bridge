/**
 * A retained Claude Code session through the real Bridge listener and a real stream-json process that starts
 * subagents and lists its commands. No model is called. The stand-in writes the lines Claude Code 2.1.346 was
 * measured to write: `system` task lines keyed by `task_id`, a child's messages under `parent_tool_use_id`, and
 * an `initialize` answer carrying the command list.
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-child-tasks'
const MODEL = 'claude-code/anthropic/sonnet'

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.346 (Claude Code)'); process.exit(0) }
fs.appendFileSync(path.join(process.cwd(), 'starts.log'), 'start\n')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = '00000000-0000-4000-8000-000000000347'
let n = 0, line = 0, clock = Date.parse('2026-01-01T00:00:00.000Z')
const stamp = () => ({ uuid: 'line-' + (++line), session_id: session, written_at: new Date(clock += 1000).toISOString() })
const system = (subtype, fields) => emit({ type: 'system', subtype, ...fields, ...stamp() })
const say = (content, parent) => emit({ type: 'assistant', uuid: 'a-' + (++line), parent_tool_use_id: parent ?? null, message: { id: 'm-' + line, model: 'claude-sonnet', content } })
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
  if (message.type === 'control_request' && message.request.subtype === 'initialize') {
    return emit({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [
      { name: 'review-pr', description: 'Review a pull request (user)', argumentHint: '<number>', descriptionEnding: ' (user)' },
      { name: 'ship', description: 'Ship the branch (project)', argumentHint: '', descriptionEnding: ' (project)' },
      { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional instructions>', builtin: true },
      { name: 'clear', description: 'Start a new session', argumentHint: '', aliases: ['reset', 'new'], builtin: true },
      { name: '__internal', description: 'kept by the runner', builtin: true },
      { name: 'bad name', description: 'not a command name' },
    ], pid: process.pid } } })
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

describe('retained Claude session: subagents as child tasks, and the runner\'s command list', () => {
  let root: string, bridge: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-child-tasks-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin,
        // The background child outlives its turn here; the turn waits for it only this long.
        CLAUDE_BACKGROUND_HOLD_MS: '500' }), port: 0 },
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

  const session = async () => {
    const id = `child-tasks-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: 'unattended-allow' })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  /** One turn: its canonical events until the terminal status, and the reply text. */
  const turn = async (id: string, message: string) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, { message, turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}` })
    expect(started.status, await started.clone().text()).toBe(202)
    const runId = String((await started.json() as Record<string, any>).run.id)
    const events: Record<string, any>[] = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 45_000)
    try {
      const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal })
      const reader = response.body!.getReader()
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
          let event: Record<string, any>
          try { event = JSON.parse(line.slice(5)) } catch { continue }
          const inner = event.event ?? event
          events.push(inner)
          if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) break reading
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      clearTimeout(deadline)
      controller.abort()
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      const snapshot = await (await call(`/v1/runs/${encodeURIComponent(runId)}`)).json() as { terminal?: boolean; status?: string }
      if (snapshot.terminal) {
        return {
          run: snapshot.status, events,
          text: events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text').map((event) => String(event.part.text)).join(''),
          tools: events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'tool').map((event) => `${event.part.tool}:${event.part.state?.status}`),
          children: events.filter((event) => event.type === 'child-task'),
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => event.type))}`)
  }

  it('lists the runner\'s commands before any turn, and a /name turn reaches the runner as typed', async () => {
    const { id, cwd } = await session()
    const listed = await call(`/v1/sessions/${id}/commands`)
    expect(listed.status, await listed.clone().text()).toBe(200)
    expect(await listed.json()).toEqual({ object: 'list', data: [
      { name: 'review-pr', description: 'Review a pull request', argumentHint: '<number>', source: 'user' },
      { name: 'ship', description: 'Ship the branch', source: 'project' },
      { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional instructions>', source: 'builtin' },
      { name: 'clear', description: 'Start a new session', aliases: ['reset', 'new'], source: 'builtin' },
    ] })
    // A second read within the freshness window asks no runner, and the read left the session without a turn.
    expect((await (await call(`/v1/sessions/${id}/commands`)).json() as { data: unknown[] }).data).toHaveLength(4)
    expect(readFileSync(join(cwd, 'starts.log'), 'utf8')).toBe('start\n')
    expect(await (await call(`/v1/sessions/${id}`)).json()).toMatchObject({ turns: 0 })

    const ran = await turn(id, '/review-pr 42')
    expect(ran.run, JSON.stringify(ran.events.filter((event) => event.type !== 'raw'))).toBe('done')
    expect(ran.text).toBe('RAN /review-pr 42')

    await call(`/v1/sessions/${id}/close`, {})
    expect((await call(`/v1/sessions/${id}/commands`)).status).toBe(409)
    expect((await call('/v1/sessions/no-such-session/commands')).status).toBe(404)
  }, 60_000)

  it('reports a subagent as one child task and keeps its messages out of the run\'s own', async () => {
    const { id } = await session()
    const delegated = await turn(id, 'delegate')
    expect(delegated.run, JSON.stringify(delegated.events.filter((event) => event.type !== 'raw'))).toBe('done')
    // The child's Bash call and text are its own transcript, not parts of this run's message.
    expect(delegated.text).toBe('CHILD-SAID child-output')
    expect(delegated.tools).toEqual(['Agent:pending', 'Agent:completed'])
    expect(delegated.children.map((event) => event.status)).toEqual(['started', 'running', 'completed', 'completed'])
    expect(new Set(delegated.children.map((event) => event.childId))).toEqual(new Set(['task-1']))
    expect(new Set(delegated.children.map((event) => event.sourceEventId)).size).toBe(4)
    const [started, running, updated, notified] = delegated.children
    expect(started).toMatchObject({ title: 'Run echo command', runner: 'claude-code',
      raw: { subagentType: 'general-purpose', taskType: 'local_agent', background: false, depth: 1, toolCallId: 'toolu_agent_1' } })
    expect(started!.time.ended).toBeUndefined()
    expect(started!.parentChildId).toBeUndefined()
    expect(running).toMatchObject({ title: 'Run echo command', raw: { activity: 'Running Print test string', lastTool: 'Bash', totalTokens: 14884, toolUses: 1 } })
    expect(running!.time.started).toBe(started!.time.started)
    expect(running!.time.updated).toBeGreaterThan(started!.time.updated)
    expect(updated!.time.ended).toBeGreaterThanOrEqual(started!.time.started)
    expect(updated!.terminalReason).toBeUndefined()
    expect(notified).toMatchObject({ raw: { summary: 'child-output', totalTokens: 2598, durationMs: 843 } })
    // The child's own lines are still in the stream, as the runner wrote them.
    expect(delegated.events.filter((event) => event.type === 'raw' && event.event?.parent_tool_use_id === 'toolu_agent_1')).toHaveLength(4)
  }, 60_000)

  it('names a nested subagent\'s parent, and carries a failed child\'s reason', async () => {
    const { id } = await session()
    const nested = await turn(id, 'nested')
    expect(nested.run, JSON.stringify(nested.events.filter((event) => event.type !== 'raw'))).toBe('done')
    expect(nested.text).toBe('CHILD-SAID child-output')
    const inner = nested.children.filter((event) => event.childId.startsWith('inner-'))
    expect(inner.map((event) => [event.status, event.parentChildId, event.terminalReason])).toEqual([
      ['started', 'task-1', undefined], ['failed', 'task-1', 'failed'], ['failed', 'task-1', 'failed']])
    expect(inner[0]).toMatchObject({ title: 'Inner work', raw: { depth: 2 } })
    expect(nested.children.filter((event) => event.childId === 'task-1').every((event) => event.parentChildId === undefined)).toBe(true)
  }, 60_000)

  it('ends a background child in the later turn that reports it, and leaves a background shell as a raw line', async () => {
    const { id } = await session()
    const first = await turn(id, 'background')
    expect(first.text).toBe('STARTED')
    expect(first.children).toMatchObject([{ childId: 'task-background', status: 'started', title: 'Long watch', raw: { background: true } }])
    const later = await turn(id, 'later')
    expect(later.text).toBe('LATER')
    expect(later.children.map((event) => [event.childId, event.status, event.terminalReason])).toEqual([
      ['task-background', 'cancelled', 'killed'], ['task-background', 'cancelled', 'stopped']])
    expect(later.children[0]!.time.started).toBe(first.children[0]!.time.started)
    expect(later.children[1]).toMatchObject({ title: 'Long watch', raw: { summary: 'stopped by the user' } })

    const shell = await turn(id, 'shell')
    expect(shell.text).toBe('SHELL')
    expect(shell.children).toEqual([])
    expect(shell.events.filter((event) => event.type === 'raw' && String(event.event?.subtype).startsWith('task_'))).toHaveLength(2)
  }, 60_000)
})
