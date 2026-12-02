/**
 * Real Claude Code and a loopback model. Import writes the JSONL shape
 * Claude 2.1.334 resumed in scripts/claude-jsonl-resume-proof.py; the next
 * turn is `claude --resume` on the public chat route. No paid seat.
 *
 * Public seam: POST /v1/context-transfers, then POST /v1/chat/completions.
 * The resumed model request contains the selected turns and not the omitted one.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import {
  canonicalAgentProfileDigest, createContextTransferRequest,
  portableContextPlanDigest, portableConversationContextDigest,
  type AgentProfile, type ContextTransferRequest,
} from '@tangle-network/agent-interface'
import { ClaudeNativeBackend } from '../src/backends/claude-native-start.js'
import { BackendRegistry } from '../src/backends/registry.js'
import { hostSpawner } from '../src/executors/host.js'
import type { Spawner } from '../src/executors/types.js'
import { SessionStore } from '../src/sessions/store.js'
import { RetainedSessionService, mountRetainedSessions } from '../src/sessions/retained.js'
import { RunRegistry } from '../src/runs/registry.js'
import { mountChatCompletions } from '../src/routes/chat-completions.js'
import { ensurePrivateDataDirectory } from '../src/runtime/single-instance.js'

const frozenProfile: AgentProfile = {
  name: 'native-transfer-conformance', harness: 'claude-code',
  model: { provider: 'anthropic', default: 'sonnet' },
  prompt: {
    systemPrompt: 'You are the native context conformance assistant 284e.',
    instructions: ['Native profile instruction 91ca.'],
  },
  resources: { instructions: 'Materialized profile resource 18de.' },
}

const bin = process.env.CLAUDE_BIN ?? join(homedir(), '.cache', 'bridge-history', 'claude-2.1.334', 'bin', 'claude')
const enabled = existsSync(bin) && process.env.CLI_BRIDGE_SKIP_REAL_CLAUDE !== '1'
const omittedMarker = 'Omitted source note 9d3f.'

function nativeRequest(cwd: string): ContextTransferRequest {
  const boundary = {
    runId: 'source-run', messageId: 'source-assistant', provider: 'tangle', environmentId: 'source-environment',
    sessionId: 'source-session', executionId: 'source-execution', requestDigest: `sha256:${'a'.repeat(64)}` as const,
  }
  const omitted = { id: 'source-omitted', role: 'user' as const, parts: [{ type: 'text' as const, text: omittedMarker }], timestamp: '2026-08-01T19:59:59.000Z' }
  const selected = [
    { id: 'source-user', role: 'user' as const, parts: [{ type: 'text' as const, text: 'Selected user part 74f2.' }, { type: 'text' as const, text: 'Second selected part b51a.' }], timestamp: '2026-08-01T20:00:00.000Z' },
    { id: 'source-assistant', role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Selected assistant acknowledgement c184.' }], timestamp: '2026-08-01T20:00:01.000Z' },
  ]
  const sourceMaterial = { source: boundary, completeness: 'complete' as const, messages: [omitted, ...selected], attachments: [] }
  const source = { ...sourceMaterial, digest: portableConversationContextDigest(sourceMaterial) }
  const contextMaterial = { source: boundary, completeness: 'partial' as const, messages: selected, attachments: [] }
  const context = { ...contextMaterial, digest: portableConversationContextDigest(contextMaterial) }
  const reason = 'Not selected for this handoff.'
  const planMaterial = {
    planId: 'native-plan', source, destination: {
      runner: 'claude-code', provider: 'cli-bridge', sessionId: 'native-logical-session', runId: 'native-first-run',
      executionId: 'native-first-execution', model: 'sonnet', profileDigest: canonicalAgentProfileDigest(frozenProfile),
    },
    messages: [
      { messageId: omitted.id, action: 'omit' as const, reason, parts: [{ partIndex: 0, action: 'omit' as const, reason }] },
      ...selected.map((message) => ({ messageId: message.id, action: 'include' as const, parts: message.parts.map((_, partIndex) => ({ partIndex, action: 'include' as const })) })),
    ],
    context, requiresAcceptance: true,
  }
  const plan = { ...planMaterial, digest: portableContextPlanDigest(planMaterial) }
  return createContextTransferRequest({
    operationId: 'native-import-operation', plan, profile: frozenProfile,
    workspace: { cwd: { base: 'host' as const, path: cwd } },
    acceptance: { planDigest: plan.digest, acceptedAt: new Date().toISOString(), acceptedBy: 'policy' as const },
  })
}

function sse(text: string): string {
  const event = (name: string, payload: unknown) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`
  return [
    event('message_start', { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

describe.skipIf(!enabled)('real Claude Code native context consumer', () => {
  it('imports the selected turns and resumes them on the next public turn', async () => {
    const directory = mkdtempSync(join(ensurePrivateDataDirectory(join(homedir(), '.cache', 'cli-bridge-native-conformance')), 'claude-'))
    const workspace = join(directory, 'workspace')
    const fixtureHome = join(directory, 'home')
    const configDir = join(fixtureHome, '.claude')
    mkdirSync(workspace, { mode: 0o700 })
    mkdirSync(fixtureHome, { mode: 0o700 })
    mkdirSync(configDir, { mode: 0o700 })
    vi.stubEnv('HOME', fixtureHome)
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
    vi.stubEnv('BRIDGE_JAIL_MODE', 'off')
    vi.stubEnv('WORKER_FS_JAIL', '')
    const modelRequests: Array<Record<string, unknown>> = []
    const modelServer = createServer((request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"ok":true}')
        return
      }
      if (request.method !== 'POST') {
        response.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {}
        modelRequests.push(parsed)
        if (request.url?.includes('count_tokens')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end('{"input_tokens":12}')
          return
        }
        if (parsed.stream === true) {
          const payload = sse('native fixture completion')
          response.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': Buffer.byteLength(payload) })
          response.end(payload)
          return
        }
        const reply = JSON.stringify({
          id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'native fixture completion' }],
          stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 4 },
        })
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(reply) })
        response.end(reply)
      })
    })
    await new Promise<void>((complete) => modelServer.listen(0, '127.0.0.1', complete))
    const address = modelServer.address()
    if (!address || typeof address === 'string') throw new Error('model fixture address missing')
    const endpoint = `http://127.0.0.1:${address.port}`
    const spawner: Spawner = (command, args, options) => hostSpawner(command, args, {
      ...options,
      env: {
        ...options.env,
        HOME: fixtureHome,
        CLAUDE_CONFIG_DIR: configDir,
        PATH: process.env.PATH,
        ANTHROPIC_BASE_URL: endpoint,
        ANTHROPIC_API_KEY: 'public-loopback-fixture',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
    })
    const request = nativeRequest(workspace)
    expect(request.plan.kind).toBe('portable-context-transfer-plan')
    expect(JSON.stringify(request)).not.toContain(omittedMarker)
    const headers = { authorization: 'Bearer fixture-owner', 'content-type': 'application/json' }
    let store: SessionStore | undefined
    let service: RetainedSessionService | undefined
    let runs: RunRegistry | undefined
    const startReceiver = (): Hono => {
      store = new SessionStore(join(directory, 'store'))
      const registry = new BackendRegistry().register(new ClaudeNativeBackend({
        bin, harness: 'claude-code', timeoutMs: 90_000, anthropicBaseUrl: endpoint, spawner,
      }))
      runs = new RunRegistry({ replayRetentionMs: 60_000, identityRetentionMs: 60_000 })
      service = new RetainedSessionService({ store, registry, runs, healthProbeTimeoutMs: 15_000 })
      const app = new Hono()
      mountRetainedSessions(app, service)
      mountChatCompletions(app, { registry, sessions: store, retainedRuns: store, runs, contextTransfers: service })
      return app
    }
    try {
      const first = startReceiver()
      const accepted = await first.request('/v1/context-transfers', { method: 'POST', headers, body: JSON.stringify(request) })
      const acceptedBody = await accepted.text()
      expect(accepted.status, acceptedBody).toBe(200)
      expect(JSON.parse(acceptedBody)).toMatchObject({ status: 'accepted', operationId: request.operationId })
      expect(store!.getRetainedControlOperation(request.operationId)?.acknowledgement).toMatchObject({ status: 'accepted', native: { phase: 'imported' } })
      const nativeId = store!.get(request.plan.destination.sessionId, 'claude-code')!.internalId
      expect(nativeId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu)
      expect(modelRequests).toHaveLength(0)
      await service!.shutdown(1_000)
      await runs!.shutdown(1_000)
      store!.close()
      store = undefined
      const restarted = startReceiver()
      const replay = await restarted.request('/v1/context-transfers', { method: 'POST', headers, body: JSON.stringify(request) })
      const replayBody = await replay.text()
      expect(replay.status, replayBody).toBe(200)
      const receipt = JSON.parse(replayBody) as { status: string; environmentId: string; omittedMessageIds: string[] }
      expect(receipt.status).toBe('replayed')
      expect(receipt.omittedMessageIds).toEqual(['source-omitted'])
      expect(modelRequests).toHaveLength(0)
      const result = await restarted.request('/v1/chat/completions', {
        method: 'POST', headers, body: JSON.stringify({
          model: 'claude-code/anthropic/sonnet', agent_profile: frozenProfile, context_transfer: request,
          provider: 'cli-bridge', environment_id: receipt.environmentId,
          session_id: request.plan.destination.sessionId, run_id: request.plan.destination.runId,
          execution_id: request.plan.destination.executionId, cwd: workspace,
          messages: [{ role: 'user', content: 'First destination user turn e083.' }],
        }),
      })
      const raw = await result.text()
      expect(result.status, raw).toBe(200)
      expect(JSON.parse(raw)).toMatchObject({ choices: [{ message: { content: 'native fixture completion' } }] })
      const turns = modelRequests.filter((body) => JSON.stringify(body).includes('First destination user turn e083.'))
      expect(turns.length).toBeGreaterThan(0)
      for (const body of modelRequests) expect(JSON.stringify(body)).not.toContain(omittedMarker)
      for (const body of turns) {
        const blob = JSON.stringify(body)
        expect(blob).toContain('Selected user part 74f2.')
        expect(blob).toContain('Second selected part b51a.')
        expect(blob).toContain('Selected assistant acknowledgement c184.')
      }
      expect(store!.get(request.plan.destination.sessionId, 'claude-code')?.internalId).toBe(nativeId)
    } finally {
      await service?.shutdown(1_000)
      await runs?.shutdown(1_000)
      store?.close()
      await new Promise<void>((complete, fail) => modelServer.close((error) => error ? fail(error) : complete()))
      vi.unstubAllEnvs()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 180_000)
})
