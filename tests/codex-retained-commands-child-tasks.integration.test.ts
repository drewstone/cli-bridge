/**
 * A retained Codex session through the real Bridge listener: the command list, a `/skill` turn, `/compact`, and
 * sub-agents as child tasks. The server is tests/fixtures/codex-app-server.cjs, which speaks what Codex 0.177.4
 * was measured to speak: `skills/list`, a `skill` input item, `thread/compact/start` as a turn of its own, and a
 * sub-agent on a thread of its own that the parent thread reports in either of Codex's two shapes. No model is called.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { canonicalCandidateDigest, interactionResponseCommandDigest } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'codex-retained-commands-child-tasks'
const MODEL = 'codex/tangle/canary-echo'
const FIXTURE = join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs')

type Event = Record<string, any>

describe('retained Codex session: runner commands, skills, compaction and child tasks', () => {
  let root: string, bridge: BridgeServer, skillFile: string
  let counter = 0
  const open: string[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'codex-commands-children-')))
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'work'))
    for (const name of ['deploy-notes', 'disabled-skill']) await mkdir(join(root, 'codex-home', 'skills', name), { recursive: true })
    skillFile = join(root, 'codex-home', 'skills', 'deploy-notes', 'SKILL.md')
    await writeFile(skillFile, '---\nname: deploy-notes\ndescription: Write the deploy notes\n---\nDEPLOY-NOTES-BODY\n')
    await writeFile(join(root, 'codex-home', 'skills', 'disabled-skill', 'SKILL.md'), '---\nname: disabled-skill\ndescription: Off\n---\nOFF\n')
    const bin = join(root, 'bin', 'codex')
    await writeFile(bin, `#!${process.execPath}\n${await readFile(FIXTURE, 'utf8')}`, { mode: 0o700 })
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
    vi.stubEnv('TANGLE_API_KEY', 'router-key-for-the-fixture')
    vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_HOST_CONFIGURATION: 'user',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
  }, 60_000)
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })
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

  /** A session on the host user's Codex home, where the user's skills live. */
  const session = async () => {
    const id = `codex-commands-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work', 'session-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: 'interactive', host_configuration: 'user' })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  /** What the stand-in logged in this working directory: one entry per launch and per request. */
  const logged = async (cwd: string) => (await readFile(join(cwd, 'codex-fixture.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Event)

  /** One turn: read its canonical events until the terminal status, answering each permission with `allow`. */
  const turn = async (id: string, message: string, allow?: (request: Event) => boolean) => {
    const n = ++counter
    const started = await call(`/v1/sessions/${id}/turns`, { turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}`,
      message, interactions: { permission: true } })
    const startedBody = await started.json() as Event
    expect(started.status, JSON.stringify(startedBody)).toBeLessThan(300)
    const runId = String(startedBody.run.id)
    const events: Event[] = []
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
          let event: Event
          try { event = JSON.parse(line.slice(5)) } catch { continue }
          const inner = event.event ?? event
          events.push(inner)
          if (inner.type === 'interaction' && allow) {
            const request = inner.request
            const binding = { ...request.binding, requestDigest: request.requestDigest }
            const reply = allow(request) ? { id: String(request.id), outcome: 'accepted', data: { grant: ['allow_once'] } } : { id: String(request.id), outcome: 'declined' }
            const sent = await call(`/v1/runs/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(request.id)}/respond`, {
              operationId: canonicalCandidateDigest({ kind: 'test-answer', binding }), binding, response: reply,
              commandDigest: interactionResponseCommandDigest({ binding, response: reply as never }),
            })
            expect(sent.status, await sent.clone().text()).toBeLessThan(300)
          }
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
        const parts = new Map<string, string>()
        for (const event of events) if (event.type === 'message.part.updated' && event.part?.type === 'text') parts.set(String(event.part.id), String(event.part.text))
        return { run: snapshot.status, events, text: [...parts.values()] }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => event.type))}`)
  }
  const shown = (events: Event[]) => JSON.stringify(events.filter((event) => event.type !== 'raw'))
  const COMMANDS = { object: 'list', data: [
    { name: 'compact', description: 'Summarize the conversation so far to free up context', source: 'builtin' },
    { name: 'deploy-notes', description: 'Write the deploy notes', source: 'user' },
  ] }

  it('lists compaction and the user\'s enabled skills from a runner that opens no thread, before any turn', async () => {
    const { id, cwd } = await session()
    const listed = await call(`/v1/sessions/${id}/commands`)
    expect(listed.status, await listed.clone().text()).toBe(200)
    expect(await listed.json()).toEqual(COMMANDS)
    // The read started one runner, asked it for its skills and nothing else, and left the session without a turn.
    const log = await logged(cwd)
    expect(log.filter((entry) => entry.launched)).toHaveLength(1)
    expect(log.map((entry) => entry.method).filter(Boolean)).toEqual(['initialize', 'initialized', 'skills/list'])
    expect(await (await call(`/v1/sessions/${id}`)).json()).toMatchObject({ turns: 0 })
    await call(`/v1/sessions/${id}/close`, {})
    expect((await call(`/v1/sessions/${id}/commands`)).status).toBe(409)
  }, 60_000)

  it('asks the session\'s live runner for the list, and runs a /skill turn as the skill with its arguments', async () => {
    const { id, cwd } = await session()
    expect((await turn(id, 'remember tulip')).text).toEqual(['OK'])
    expect(await (await call(`/v1/sessions/${id}/commands`)).json()).toEqual(COMMANDS)
    // No second runner was started for the list.
    expect((await logged(cwd)).filter((entry) => entry.launched)).toHaveLength(1)

    const ran = await turn(id, '/deploy-notes staging now')
    expect(ran.run, shown(ran.events)).toBe('done')
    expect(ran.text).toEqual(['SKILL deploy-notes DEPLOY-NOTES-BODY TEXT $deploy-notes staging now'])
    // Text that names no command, a disabled skill, and a path are prompts as written.
    expect((await turn(id, '/no-such-command x')).text).toEqual(['ECHO(/no-such-command x)'])
    expect((await turn(id, '/disabled-skill x')).text).toEqual(['ECHO(/disabled-skill x)'])
    expect((await turn(id, '/usr/bin/env is a path')).text).toEqual(['ECHO(/usr/bin/env is a path)'])
    const inputs = (await logged(cwd)).filter((entry) => entry.method === 'turn/start').map((entry) => entry.params.input as Event[])
    expect(inputs[1]).toEqual([{ type: 'skill', name: 'deploy-notes', path: skillFile }, { type: 'text', text: '$deploy-notes staging now', text_elements: [] }])
    expect(inputs.slice(2).map((input) => input.map((part) => part.type))).toEqual([['text'], ['text'], ['text']])
  }, 60_000)

  it('runs /compact as Codex\'s own compaction turn, and the session goes on', async () => {
    const { id, cwd } = await session()
    expect((await turn(id, 'remember tulip')).text).toEqual(['OK'])
    const compacted = await turn(id, '/compact')
    expect(compacted.run, shown(compacted.events)).toBe('done')
    expect(compacted.text).toEqual([])
    expect(compacted.events.filter((event) => event.type === 'status').map((event) => event.status).slice(-2)).toEqual(['processing', 'completed'])
    expect((await turn(id, 'recall')).text).toEqual(['you said tulip (compacted 1)'])
    const log = await logged(cwd)
    expect(log.filter((entry) => entry.method === 'thread/compact/start')).toHaveLength(1)
    // The compaction was no prompt: Codex was sent the two ordinary turns only.
    expect(log.filter((entry) => entry.method === 'turn/start').map((entry) => entry.params.input[0].text)).toEqual(['remember tulip', 'recall'])
  }, 60_000)

  it('reports a sub-agent as one child task and hands its approval to the caller', async () => {
    const { id, cwd } = await session()
    const asked: Event[] = []
    const ran = await turn(id, 'spawn child.txt', (request) => { asked.push(request); return true })
    expect(ran.run, shown(ran.events)).toBe('done')
    // The child's own message is not the run's.
    expect(ran.text).toEqual(['CHILD WROTE'])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ kind: 'permission', title: 'Permission: command' })
    expect(String(asked[0]!.body)).toContain('touch child.txt')
    expect(existsSync(join(cwd, 'child.txt'))).toBe(true)
    const tasks = ran.events.filter((event) => event.type === 'child-task')
    expect(tasks.map((task) => task.status), shown(ran.events)).toEqual(['started', 'running', 'completed'])
    expect(new Set(tasks.map((task) => task.childId)).size).toBe(1)
    expect(new Set(tasks.map((task) => task.sourceEventId)).size).toBe(3)
    expect(tasks[0]).toMatchObject({ title: 'writer', runner: 'codex', raw: { agentPath: '/root/writer', model: 'fixture-model' } })
    expect(tasks[2]!.time.ended).toBeGreaterThanOrEqual(tasks[0]!.time.started)
    expect(tasks[0]!.time.ended).toBeUndefined()
    // Each event is ordered against the approval: the task was running when it asked.
    const order = ran.events.filter((event) => event.type === 'child-task' || event.type === 'interaction').map((event) => event.status ?? event.type)
    expect(order).toEqual(['started', 'running', 'interaction', 'completed'])
  }, 60_000)

  it('reports a sub-agent named by the older tool family, and a refused child command fails that task', async () => {
    const { id, cwd } = await session()
    const ran = await turn(id, 'spawn older.txt v1', () => false)
    expect(ran.run, shown(ran.events)).toBe('done')
    expect(ran.text).toEqual(['CHILD REFUSED'])
    expect(existsSync(join(cwd, 'older.txt'))).toBe(false)
    const tasks = ran.events.filter((event) => event.type === 'child-task')
    expect(tasks.map((task) => task.status), shown(ran.events)).toEqual(['started', 'running', 'failed'])
    expect(tasks[0]).toMatchObject({ title: 'write older.txt', raw: { tool: 'spawnAgent', model: 'fixture-model' } })
    expect(tasks[2]).toMatchObject({ terminalReason: 'failed' })
    expect((await logged(cwd)).filter((entry) => entry.approval === 'child command')).toMatchObject([{ answer: { decision: 'decline' } }])
  }, 60_000)
})
