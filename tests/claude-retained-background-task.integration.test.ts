/**
 * A retained Claude Code session whose turn starts a background task (`run_in_background`) that ends after the
 * turn's `result`, through the real Bridge listener and a stream-json stand-in. The stand-in writes what Claude
 * Code 2.1.347 was measured to write: `task_started` with `is_backgrounded`, the `result`, then on the task's end
 * `task_updated`, `task_notification`, `background_tasks_changed` and a turn Claude starts on its own (`system`
 * `init`) that asks a permission. No model is called.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'claude-retained-background-task'
const MODEL = 'claude-code/anthropic/sonnet'
const HOLD_MS = 2_000

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.347 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = '00000000-0000-4000-8000-000000000348'
let n = 0, line = 0, waiting = null
const id = (prefix) => prefix + '-' + (++line)
const system = (subtype, fields) => emit({ type: 'system', subtype, session_id: session, uuid: id('s'), ...fields })
const say = (content, parent) => emit({ type: 'assistant', uuid: id('a'), parent_tool_use_id: parent ?? null, message: { id: id('m'), model: 'claude-sonnet', content } })
const hear = (content) => emit({ type: 'user', uuid: id('u'), parent_tool_use_id: null, message: { role: 'user', content } })
const finish = (text) => {
  say([{ type: 'text', text }])
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
}
/** The turn Claude starts by itself: one Bash call that waits on a permission answer. */
const selfTurn = (word) => {
  system('init', { model: 'claude-sonnet', permissionMode: 'default' })
  const call = 'toolu_self_' + word
  say([{ type: 'tool_use', id: call, name: 'Bash', input: { command: 'echo after' } }])
  waiting = { id: 'perm-' + word, then: (behavior) => {
    hear([{ type: 'tool_result', tool_use_id: call, content: behavior === 'allow' ? 'after' : 'denied', is_error: behavior !== 'allow' }])
    finish(word + ':' + behavior)
  } }
  emit({ type: 'control_request', request_id: waiting.id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo after' } } })
}
system('init', { model: 'claude-sonnet', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type === 'control_response' && waiting && message.response.request_id === waiting.id) {
    const behavior = message.response.subtype === 'success' ? message.response.response.behavior : 'error'
    fs.appendFileSync(path.join(process.cwd(), 'answers.log'), waiting.id + ' ' + behavior + '\n')
    emit({ type: 'control_response', response: { request_id: waiting.id } })
    const then = waiting.then
    waiting = null
    return then(behavior)
  }
  if (message.type !== 'user') return
  n += 1
  const text = String(message.message.content[0].text)
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  hear([{ type: 'text', text }])
  if (text === 'watch' || text === 'forever') {
    const call = 'toolu_bg_' + n, task = 'bg-' + n
    say([{ type: 'tool_use', id: call, name: 'Bash', input: { command: 'sleep 1', run_in_background: true } }])
    system('task_started', { task_id: task, tool_use_id: call, description: 'Wait', is_backgrounded: true, task_type: 'local_bash' })
    system('background_tasks_changed', { tasks: [{ task_id: task, task_type: 'local_bash' }] })
    hear([{ type: 'tool_result', tool_use_id: call, content: 'Command running in background with ID: ' + task }])
    finish('WATCHING ')
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
    if (text === 'watch') setTimeout(() => {
      system('task_updated', { task_id: task, patch: { status: 'completed' } })
      system('task_notification', { task_id: task, tool_use_id: call, status: 'completed', summary: 'done' })
      system('background_tasks_changed', { tasks: [] })
      selfTurn('WOKE')
    }, 400)
  } else if (text === 'agent') {
    // A background subagent that keeps writing its own messages after the parent's result and never ends.
    const call = 'toolu_agent_' + n, task = 'agent-' + n
    say([{ type: 'tool_use', id: call, name: 'Agent', input: { description: 'Long watch', prompt: 'go', run_in_background: true } }])
    system('task_started', { task_id: task, tool_use_id: call, description: 'Long watch', is_backgrounded: true, task_type: 'local_agent' })
    hear([{ type: 'tool_result', tool_use_id: call, content: 'started in background' }])
    finish('DELEGATED')
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
    setTimeout(() => say([{ type: 'text', text: 'child still working' }], call), 300)
  } else if (text === 'late') {
    finish('IDLE')
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
    setTimeout(() => selfTurn('LATE'), 300)
  } else {
    finish('RAN ' + text)
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
  }
})
`

describe('retained Claude session: a background task that ends after the turn\'s result', () => {
  let root: string, bridge: BridgeServer
  let counter = 0

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-background-task-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin,
        CLAUDE_BACKGROUND_HOLD_MS: String(HOLD_MS) }), port: 0 },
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
    const id = `background-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: 'unattended-allow' })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  /** One turn: admitted, read to its terminal status; its reply text and run status. */
  const turn = async (id: string, message: string) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, { message, turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}` })
    expect(started.status, `turn ${JSON.stringify(message)}: ${await started.clone().text()}`).toBe(202)
    const runId = String((await started.json() as Record<string, any>).run.id)
    const events: Record<string, any>[] = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 20_000)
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
          run: snapshot.status,
          text: events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text').map((event) => String(event.part.text)).join(''),
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => event.type))}`)
  }

  const answers = (cwd: string) => existsSync(join(cwd, 'answers.log')) ? readFileSync(join(cwd, 'answers.log'), 'utf8') : ''

  it('keeps the turn open until Claude\'s own turn after the task ends, so the next message is admitted', async () => {
    const { id, cwd } = await session()
    const watched = await turn(id, 'watch')
    expect(watched.run).toBe('done')
    // The turn Claude started when the task ended is part of the caller's turn, and its permission was answered.
    expect(watched.text).toBe('WATCHING WOKE:allow')
    expect(answers(cwd)).toBe('perm-WOKE allow\n')
    // The recorded boundary is the one Claude is at, so the next message is a turn, not a boundary_mismatch.
    expect((await turn(id, 'next')).text).toBe('RAN next')
  }, 60_000)

  it('settles a held turn at the cap when the task outlives it', async () => {
    const { id } = await session()
    const startedAt = Date.now()
    const held = await turn(id, 'forever')
    expect(held.run).toBe('done')
    expect(held.text).toBe('WATCHING ')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(HOLD_MS - 100)
    expect((await turn(id, 'next')).text).toBe('RAN next')
  }, 60_000)

  it('settles at the cap while a background subagent keeps writing its own messages', async () => {
    const { id } = await session()
    const startedAt = Date.now()
    const held = await turn(id, 'agent')
    expect(held.run).toBe('done')
    expect(held.text).toBe('DELEGATED')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(HOLD_MS - 100)
  }, 60_000)

  it('denies a permission request Claude makes outside any turn instead of leaving it unanswered', async () => {
    const { id, cwd } = await session()
    expect((await turn(id, 'late')).text).toBe('IDLE')
    for (let attempt = 0; attempt < 50 && !answers(cwd); attempt++) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(answers(cwd)).toBe('perm-LATE deny\n')
  }, 60_000)
})
