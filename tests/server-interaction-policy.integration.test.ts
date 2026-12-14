/**
 * A Bridge whose operator decides who answers a prompt: `BRIDGE_INTERACTION_POLICY`. Through the real listener and a
 * real stream-json process that asks permission before it writes; no model is called.
 *
 * The caller here sends what agent-provider-cli-bridge 2.0.39 sends for every runner: a session created `interactive`
 * and a turn that admits `permission`. On a Bridge nobody watches (a boxed fleet lane's), that prompt waits forever.
 * The operator's policy answers it, whatever the caller asked, and stays out of the session's create digest, which the
 * provider compares with the digest of the body it sent.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'server-interaction-policy'
const MODEL = 'claude-code/anthropic/sonnet'

// One retained process: each user message asks to Write <cwd>/<file>, waits for the answer, writes only when allowed.
const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.326 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const session = '00000000-0000-4000-8000-000000000528'
let pending = null, n = 0
emit({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet' })
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type === 'user') {
    n += 1
    const file = String(message.message.content[0].text).match(/write (\S+)/)[1]
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
    pending = { id: 'perm-' + n, file }
    emit({ type: 'control_request', request_id: pending.id, request: { subtype: 'can_use_tool', tool_name: 'Write',
      input: { file_path: path.join(process.cwd(), file), content: 'written' } } })
  } else if (message.type === 'control_response' && pending && message.response.request_id === pending.id) {
    emit({ type: 'control_response', response: { request_id: pending.id } })
    const allowed = message.response.subtype === 'success' && message.response.response.behavior === 'allow'
    if (allowed) fs.writeFileSync(path.join(process.cwd(), pending.file), 'written')
    const text = allowed ? 'WROTE' : 'REFUSED'
    emit({ type: 'assistant', uuid: 'a-' + n, message: { id: 'm-' + n, model: 'claude-sonnet', content: [{ type: 'text', text }] } })
    emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false,
      usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
    pending = null
  }
})
`

type Json = Record<string, any>

describe('BRIDGE_INTERACTION_POLICY: the operator answers every retained prompt', () => {
  let root: string, bin: string
  const bridges: BridgeServer[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'server-interaction-policy-')))
    bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
  })
  afterAll(async () => {
    for (const bridge of bridges) await bridge.close()
    await rm(root, { recursive: true, force: true })
  })

  const start = async (name: string, policy: string) => {
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, `state-${name}`), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin,
        BRIDGE_INTERACTION_POLICY: policy }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
    bridges.push(bridge)
    return bridge
  }

  const call = async (bridge: BridgeServer, path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  /** The run's canonical events up to its terminal status, or up to a prompt published to the caller, which nobody here answers. */
  const read = async (bridge: BridgeServer, runId: string) => {
    const events: Json[] = []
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
          let event: Json
          try { event = JSON.parse(line.slice(5)) } catch { continue }
          const inner = event.event ?? event
          events.push(inner)
          if (inner.type === 'interaction') break reading
          if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) break reading
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      clearTimeout(deadline)
      controller.abort()
    }
    return events
  }

  /** One interactive session and one turn admitting `permission`, as the provider sends them; the turn may name a policy. */
  const run = async (bridge: BridgeServer, id: string, file: string, turnPolicy?: string) => {
    const cwd = await mkdtemp(join(root, 'work-'))
    const create = { id, model: MODEL, cwd, interaction_policy: 'interactive' }
    const created = await call(bridge, '/v1/sessions', create)
    const view = await created.json() as Json
    expect(created.status, JSON.stringify(view)).toBeLessThan(300)
    const turn = await call(bridge, `/v1/sessions/${id}/turns`, {
      message: `write ${file}`, turn_id: `${id}-turn`, run_id: `${id}-run`, execution_id: `${id}-execution`,
      interactions: { permission: true }, ...(turnPolicy ? { interaction_policy: turnPolicy } : {}),
    })
    const admitted = await turn.json() as Json
    expect(turn.status, JSON.stringify(admitted)).toBeLessThan(300)
    const events = await read(bridge, String(admitted.run.id))
    await call(bridge, `/v1/sessions/${id}/close`, {})
    return { cwd, create, view, events }
  }

  it('allows a prompt an interactive caller would have been asked, and digests only what the caller sent', async () => {
    const bridge = await start('allow', 'unattended-allow')
    const { cwd, create, view, events } = await run(bridge, 'operator-allow', 'allowed.txt')
    expect(events.filter((event) => event.type === 'interaction').map((event) => event.request?.title)).toEqual([])
    expect(events).toContainEqual(expect.objectContaining({ type: 'warning', code: 'interaction_answered_by_policy' }))
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'completed' })
    expect(existsSync(join(cwd, 'allowed.txt'))).toBe(true)
    expect(view.create_request_digest).toBe(canonicalCandidateDigest(create))
  }, 60_000)

  it('denies a prompt the caller asked to have allowed', async () => {
    const bridge = await start('deny', 'unattended-deny')
    const { cwd, events } = await run(bridge, 'operator-deny', 'denied.txt', 'unattended-allow')
    expect(events.filter((event) => event.type === 'interaction').map((event) => event.request?.title)).toEqual([])
    expect(events).toContainEqual(expect.objectContaining({ type: 'warning', code: 'interaction_answered_by_policy',
      message: expect.stringContaining('deny') }))
    expect(existsSync(join(cwd, 'denied.txt'))).toBe(false)
  }, 60_000)

  it('refuses a policy it does not know, and leaves the choice to callers when none is set', () => {
    expect(() => loadConfig({ BRIDGE_INTERACTION_POLICY: 'allow' })).toThrow(/BRIDGE_INTERACTION_POLICY/u)
    expect(loadConfig({}).interactionPolicy).toBeUndefined()
    expect(loadConfig({ BRIDGE_INTERACTION_POLICY: 'interactive' }).interactionPolicy).toBeUndefined()
    expect(loadConfig({ BRIDGE_INTERACTION_POLICY: 'unattended-allow' }).interactionPolicy).toBe('unattended-allow')
  })
})
