// deploy-check: full run only. Its real OpenCode turn timed out at 90 s on a loaded Beelink gate in every beelink2 deploy
// check that reached it (b6a30750: "opencode execution timed out after 90000ms").
/**
 * Real OpenCode and a loopback model. Import goes through `opencode import`;
 * the next turn is `opencode run -s` on the public chat route. No paid seat.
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
import { OpencodeBackend } from '../src/backends/opencode.js'
import { BackendRegistry } from '../src/backends/registry.js'
import { hostSpawner } from '../src/executors/host.js'
import type { Spawner } from '../src/executors/types.js'
import { SessionStore } from '../src/sessions/store.js'
import { RetainedSessionService, mountRetainedSessions } from '../src/sessions/retained.js'
import { RunRegistry } from '../src/runs/registry.js'
import { mountChatCompletions } from '../src/routes/chat-completions.js'
import { ensurePrivateDataDirectory } from '../src/runtime/single-instance.js'

const frozenProfile: AgentProfile = {
  name: 'native-transfer-conformance', harness: 'opencode',
  model: { provider: 'fixture', default: 'echo' },
  prompt: {
    systemPrompt: 'You are the native context conformance assistant 284e.',
    instructions: ['Native profile instruction 91ca.'],
  },
  resources: { instructions: 'Materialized profile resource 18de.' },
}

const bin = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode', 'bin', 'opencode')
const enabled = existsSync(bin) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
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
      runner: 'opencode', provider: 'cli-bridge', sessionId: 'native-logical-session', runId: 'native-first-run',
      executionId: 'native-first-execution', model: 'fixture/echo', profileDigest: canonicalAgentProfileDigest(frozenProfile),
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

function sse(chunks: unknown[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`
}

describe.skipIf(!enabled)('real OpenCode native context consumer', () => {
  it('imports the selected turns and resumes them on the next public turn', async () => {
    const directory = mkdtempSync(join(ensurePrivateDataDirectory(join(homedir(), '.cache', 'cli-bridge-native-conformance')), 'opencode-'))
    const workspace = join(directory, 'workspace')
    const fixtureHome = join(directory, 'home')
    mkdirSync(workspace, { mode: 0o700 })
    mkdirSync(fixtureHome, { mode: 0o700 })
    vi.stubEnv('HOME', fixtureHome)
    vi.stubEnv('XDG_CONFIG_HOME', join(fixtureHome, 'config'))
    vi.stubEnv('BRIDGE_JAIL_MODE', 'off')
    vi.stubEnv('WORKER_FS_JAIL', '')
    const modelRequests: Array<Record<string, unknown>> = []
    const modelServer = createServer((request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'echo', object: 'model' }] }))
        return
      }
      if (request.method !== 'POST') {
        response.writeHead(404).end()
        return
      }
      let body = ''
      request.on('data', (chunk) => { body += chunk.toString() })
      request.on('end', () => {
        const parsed = JSON.parse(body) as Record<string, unknown>
        modelRequests.push(parsed)
        if (parsed.stream === true) {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(sse([
            { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'echo', choices: [{ index: 0, delta: { role: 'assistant', content: 'native fixture completion' }, finish_reason: null }] },
            { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'echo', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 16, completion_tokens: 4, total_tokens: 20 } },
          ]))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'c', object: 'chat.completion', model: 'echo',
          choices: [{ index: 0, message: { role: 'assistant', content: 'native fixture completion' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 16, completion_tokens: 4, total_tokens: 20 },
        }))
      })
    })
    await new Promise<void>((complete) => modelServer.listen(0, '127.0.0.1', complete))
    const address = modelServer.address()
    if (!address || typeof address === 'string') throw new Error('model fixture address missing')
    const endpoint = `http://127.0.0.1:${address.port}/v1`
    const spawner: Spawner = (command, args, options) => hostSpawner(command, args, {
      ...options,
      env: {
        ...options.env,
        HOME: fixtureHome,
        PATH: process.env.PATH,
        XDG_CONFIG_HOME: join(fixtureHome, 'config'),
        XDG_CACHE_HOME: join(fixtureHome, 'cache'),
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_CONFIG_CONTENT: fixtureConfig(options.env?.OPENCODE_CONFIG_CONTENT, endpoint),
      },
    })
    const request = nativeRequest(workspace)
    expect(request.plan.kind).toBe('portable-context-transfer-plan')
    expect(JSON.stringify(request)).not.toContain(omittedMarker)
    const headers = { authorization: 'Bearer fixture-owner', 'content-type': 'application/json' }
    let store: SessionStore | undefined
    let service: RetainedSessionService | undefined
    let runs: RunRegistry | undefined
    let backend: OpencodeBackend
    const startReceiver = (): Hono => {
      store = new SessionStore(join(directory, 'store'))
      backend = new OpencodeBackend({ bin, timeoutMs: 90_000, stateDir: join(directory, 'native'), spawner })
      const registry = new BackendRegistry().register(backend)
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
      const nativeId = store!.get(request.plan.destination.sessionId, 'opencode')!.internalId
      expect(nativeId).toMatch(/^ses_[0-9a-f]{24}$/u)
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
      await backend!.health() // a restarted Bridge reads the version again, which lets it prepare the plugin package
      const result = await restarted.request('/v1/chat/completions', {
        method: 'POST', headers, body: JSON.stringify({
          model: 'opencode/fixture/echo', agent_profile: frozenProfile, context_transfer: request,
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
      expect(store!.get(request.plan.destination.sessionId, 'opencode')?.internalId).toBe(nativeId)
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

function fixtureConfig(existing: string | undefined, baseURL: string): string {
  const parsed = existing ? JSON.parse(existing) as Record<string, unknown> : {}
  const provider = parsed.provider && typeof parsed.provider === 'object' ? parsed.provider as Record<string, unknown> : {}
  const agent = parsed.agent && typeof parsed.agent === 'object' ? parsed.agent as Record<string, unknown> : {}
  const title = agent.title && typeof agent.title === 'object' ? agent.title as Record<string, unknown> : {}
  return JSON.stringify({
    ...parsed,
    model: 'fixture/echo',
    small_model: 'fixture/echo',
    agent: { ...agent, title: { ...title, disable: true } },
    provider: {
      ...provider,
      fixture: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Fixture',
        options: { baseURL, apiKey: 'public-loopback-fixture' },
        models: { echo: { name: 'echo' } },
      },
    },
  })
}
