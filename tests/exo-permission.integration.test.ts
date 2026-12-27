import { copyFile, chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { interactionResponseCommandDigest } from '@tangle-network/agent-interface'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

describe('Exo native turns through the Bridge', () => {
  let root: string, server: BridgeServer
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bridge-exo-'))
    const bin = join(root, 'exo.mjs')
    await copyFile(new URL('./fixtures/exo-permission.mjs', import.meta.url), bin)
    await chmod(bin, 0o700)
    vi.stubEnv('EXO_HOME', join(root, 'home'))
    vi.stubEnv('EXO_MODEL_BASE_URL', 'http://127.0.0.1:9/v1')
    vi.stubEnv('EXO_MODEL_API_KEY', 'synthetic')
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'exo',
      EXO_BIN: bin, BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    server = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    try { await server?.close() } finally { vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }) }
  })
  const post = async (path: string, data: unknown) => {
    const response = await fetch(server.url + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(20_000) })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  const chat = (content: string) => post('/v1/chat/completions', { model: 'exo/fixture', cwd: root, stream: false, messages: [{ role: 'user', content }] })

  it.each([['empty', /assistant|output/i], ['incomplete', /tool result/i], ['ask', /permission|approval/i]] as const)(
    'reports a failed one-shot turn for %s', async (prompt, message) => {
      const response = await chat(prompt)
      expect(response.status >= 400 || response.body.choices?.[0]?.finish_reason === 'error', JSON.stringify(response.body)).toBe(true)
      if (prompt === 'incomplete') expect(response.body.choices?.[0]?.message.content).toBe('Starting the tool.')
      expect(response.body.error?.message).toMatch(message)
    })

  it('projects the tool call on a completed one-shot turn', async () => {
    const response = await chat('echo')
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.choices[0].message).toMatchObject({ content: 'canned',
      tool_calls: [{ id: 'echo-call', function: { name: 'echo', arguments: '{"text":"canned"}' } }] })
  })

  it('routes each retained answer back to its Exo session and turn', async () => {
    const id = 'exo-permissions'
    const created = await post('/v1/sessions', { id, model: 'exo/fixture', cwd: root })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    try {
      for (const decision of ['allow_once', 'deny'] as const) {
        const runId = id + '-' + decision
        const begun = await post('/v1/sessions/' + id + '/turns', { message: 'echo', turn_id: runId, run_id: runId, execution_id: runId, interactions: { permission: true } })
        expect(begun.status, JSON.stringify(begun.body)).toBeLessThan(300)
        const events = await fetch(server.url + '/v1/runs/' + runId + '/events', { signal: AbortSignal.timeout(20_000) })
        let asked = 0, text = '', status = ''
        for await (const line of createInterface({ input: Readable.fromWeb(events.body!) })) {
          if (!line.startsWith('data:')) continue
          const envelope = JSON.parse(line.slice(5))
          const event = envelope.event ?? envelope
          if (event.type === 'status') status = event.status
          if (event.type === 'message.part.updated' && event.part?.type === 'text') text += event.delta ?? ''
          if (event.type !== 'interaction') continue
          asked++
          const request = event.request
          expect(request.kind).toBe('permission')
          const binding = { ...request.binding, requestDigest: request.requestDigest }
          const response = decision === 'allow_once' ? { id: String(request.id), outcome: 'accepted' as const, data: { grant: [decision] } }
            : { id: String(request.id), outcome: 'cancelled' as const }
          const replied = await post('/v1/runs/' + runId + '/interactions/' + encodeURIComponent(request.id) + '/respond',
            { operationId: runId, binding, response, commandDigest: interactionResponseCommandDigest({ binding, response }) })
          expect(replied.status, JSON.stringify(replied.body)).toBeLessThan(300)
        }
        expect(asked).toBe(1)
        expect(text).toBe(decision === 'allow_once' ? 'canned' : 'denied')
        expect(status).toBe('completed')
      }
    } finally {
      await post('/v1/sessions/' + id + '/close', {})
    }
  }, 60_000)
})
