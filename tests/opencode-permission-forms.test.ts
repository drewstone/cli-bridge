import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { canonicalCandidateDigest, interactionResponseCommandDigest, type InteractionResponse } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'opencode-native-session'
const MODEL = 'opencode/fixture/m'
const FIXTURE = join(import.meta.dirname, 'fixtures', 'opencode-permission-serve.cjs')

type Event = Record<string, any>

describe('OpenCode retained permission modes', () => {
  let root: string, bridge: BridgeServer
  let counter = 0
  const open: string[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-native-')))
    // Beside the workspaces, never their ancestor: the jail refuses to expose a workspace's parent.
    await mkdir(join(root, 'bin'))
    const bin = join(root, 'bin', 'opencode')
    await writeFile(bin, `#!${process.execPath}\n${await readFile(FIXTURE, 'utf8')}`, { mode: 0o700 })
    await mkdir(join(root, 'work'))
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: bin }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
  }, 60_000)
  afterEach(async () => {
    for (const id of open.splice(0)) await call(`/v1/sessions/${id}/close`, {})
  })
  afterAll(async () => {
    await bridge?.close()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const session = async (policy = 'unattended-allow', outputSchema?: Record<string, unknown>, profile?: Record<string, unknown>) => {
    const id = `opencode-native-${++counter}`
    open.push(id)
    const cwd = await mkdtemp(join(root, 'work', 'session-'))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: policy, agent_profile: profile,
      ...(outputSchema ? { provider_options: { outputSchema } } : {}) })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    return { id, cwd }
  }

  const turn = async (id: string, message: string, interactions?: Record<string, boolean>) => {
    const turnId = `${id}-turn-${++counter}`
    const response = await call(`/v1/sessions/${id}/turns`, { message, interactions, turn_id: turnId, run_id: `${turnId}-run`, execution_id: `${turnId}-execution` })
    const body = await response.json() as Event
    expect(response.status, JSON.stringify(body)).toBeLessThan(300)
    return String(body.run.id)
  }

  /** A run's canonical events until its terminal status, then its terminal snapshot. */
  const settle = async (runId: string, answer?: (request: Event) => InteractionResponse) => {
    const events: Event[] = []
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 45_000)
    try {
      const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, {
        headers: { authorization: `Bearer ${BEARER}` }, signal: controller.signal,
      })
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
          if (inner.type === 'interaction' && answer) {
            const request = inner.request
            const binding = { ...request.binding, requestDigest: request.requestDigest }
            const response = answer(request)
            const sent = await call(`/v1/runs/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(request.id)}/respond`, {
              operationId: canonicalCandidateDigest({ binding, response }), binding, response,
              commandDigest: interactionResponseCommandDigest({ binding, response }),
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
      if (snapshot.terminal) return { events, status: snapshot.status, text: textOf(events) }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`run ${runId} reported no terminal snapshot; events: ${JSON.stringify(events.map((event) => event.type))}`)
  }

  const textOf = (events: Event[]) => events
    .filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text' && typeof event.delta === 'string')
    .map((event) => event.delta).join('')
  const fixtureLog = async (cwd: string) => (await readFile(join(cwd, 'opencode-fixture.log'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line) as Event)

  it('delivers question and plan answers to an interactive session', async () => {
    const { id } = await session('interactive')
    const asked = await settle(await turn(id, 'ask', { question: true }), request => {
      expect(request.kind).toBe('question')
      expect(request.answerSpec.fields[0]).toMatchObject({ label: 'Choose a color', options: [{ value: 'Blue' }] })
      return { id: request.id, outcome: 'accepted', data: { [request.answerSpec.fields[0].name]: ['Blue'] } }
    })
    expect(asked.text).toBe('Blue')
    const planned = await settle(await turn(id, 'plan', { plan: true }), request => {
      expect(request.kind).toBe('plan')
      return { id: request.id, outcome: 'accepted', data: { decision: ['approve'] } }
    })
    expect(planned.text).toBe('Yes')
  }, 60_000)

  it('requires the native session policy before admitting a reviewed prompt', async () => {
    const { id, cwd } = await session('interactive')
    await writeFile(join(cwd, 'session-read-unavailable'), '')
    const result = await settle(await turn(id, 'recall'))
    expect(result.status).toBe('error')
    expect((await fixtureLog(cwd)).some(entry => entry.method === 'POST' && entry.path?.endsWith('/message'))).toBe(false)
  }, 60_000)

  it('refuses interpolation in a project agent before starting a restricted runner', async () => {
    const { id, cwd } = await session('interactive', undefined, { name: 'reader', permissions: { edit: 'deny' } })
    const dir = join(cwd, '.opencode', 'agent', 'review')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'label.md'), '---\nmode: subagent\ndescription: Review a label\n---\n{env:LABEL_FIXTURE_UNSET}\n')
    const runId = id + '-label-run'
    const response = await call('/v1/sessions/' + id + '/turns', {
      message: 'Read the label.', run_id: runId, turn_id: runId, execution_id: runId,
    })
    const body = await response.json()
    expect(response.status, JSON.stringify(body)).toBe(501)
    expect(body).toMatchObject({ error: { type: 'capability_denied', message: expect.stringContaining('agent interpolation') } })
    await expect(readFile(join(cwd, 'opencode-fixture.log'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('confirms the resolved agent permissions again before a restricted unattended prompt', async () => {
    const { id, cwd } = await session('unattended-allow', undefined, {
      name: 'review', harness: 'opencode', permissions: { edit: 'deny', bash: 'deny', task: 'deny' },
    })
    expect((await settle(await turn(id, 'remember plum'))).status).toBe('done')
    await writeFile(join(cwd, 'agent-read-unavailable'), '')
    const second = await settle(await turn(id, 'recall'))
    expect(second.status).toBe('error')
    const prompts = (await fixtureLog(cwd)).filter(entry => entry.method === 'POST' && entry.path?.endsWith('/message'))
    expect(prompts).toHaveLength(1)
  }, 60_000)

})
