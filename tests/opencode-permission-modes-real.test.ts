import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { canonicalCandidateDigest, interactionResponseCommandDigest, type InteractionRequest, type InteractionResponse } from '@tangle-network/agent-interface'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const bin = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const key = 'opencode-permission-fixture'
const model = 'opencode/permission-fixture/local'
const agentName = 'label-reader'
const childPrompt = 'Give the label from your own instructions.'
const delegatePrompt = 'Ask the label reader for its label.'
const projectHint = 'The label is white cedar.'
const profileHint = 'The label is red maple.'

function seedProjectAgent(dir: string): void {
  const path = join(dir, '.opencode', 'agents')
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, agentName + '.md'), [
    '---', 'description: Reports the project label', 'mode: subagent', 'permission:', '  edit: allow', '  bash: allow',
    '---', projectHint, '',
  ].join('\n'))
}

type WireRequest = {
  messages: { role: string; content: unknown }[]
  tools?: { function: { name: string } }[]
}

function completion(delta: object, reason: string): string {
  const frame = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'local',
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n'
  return frame(delta, null) + frame({}, reason) + 'data: [DONE]\n\n'
}

describe.skipIf(!existsSync(bin) || process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE === '1')('permission modes are applied by real OpenCode', () => {
  let root: string, cwd: string, bridge: BridgeServer
  const requests: WireRequest[] = []
  const scripted = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as WireRequest
    requests.push(body)
    const last = body.messages.at(-1)
    res.setHeader('Content-Type', 'text/event-stream')
    const userMessage = last?.role === 'user' ? JSON.stringify(last.content) : ''
    if (userMessage.includes(delegatePrompt)) {
      res.end(completion({ role: 'assistant', tool_calls: [{ index: 0, id: 'label_task', type: 'function', function: {
        name: 'task', arguments: JSON.stringify({ description: 'Consult the label reader', prompt: childPrompt, subagent_type: agentName }),
      } }] }, 'tool_calls'))
    } else if (userMessage.includes(childPrompt)) {
      const instructions = body.messages.filter(item => item.role === 'system').map(item => JSON.stringify(item.content))
      const label = [projectHint, profileHint].find(hint => instructions.some(text => text.includes(hint)))
      res.end(completion({ role: 'assistant', content: label ?? 'No label provided.' }, 'stop'))
    } else if (userMessage.includes('read the clock label')) {
      res.end(completion({ role: 'assistant', tool_calls: [{ index: 0, id: 'clock_label', type: 'function', function: {
        name: 'bash', arguments: JSON.stringify({ command: 'printf noon', description: 'Read the clock label' }),
      } }] }, 'tool_calls'))
    } else res.end(completion({ role: 'assistant', content: 'Done' }, 'stop'))
  })

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'bridge-oc-permission-'))
    cwd = join(root, 'workspace')
    mkdirSync(cwd)
    for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
      const path = join(root, name.toLowerCase())
      mkdirSync(path)
      vi.stubEnv(name, path)
    }
    scripted.listen(0, '127.0.0.1')
    await once(scripted, 'listening')
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', JSON.stringify({ agent: { title: { disable: true } },
      provider: { 'permission-fixture': { npm: '@ai-sdk/openai-compatible', name: 'Fixture',
        options: { baseURL: `http://127.0.0.1:${(scripted.address() as AddressInfo).port}/v1`, apiKey: key },
        models: { local: { name: 'local', tool_call: true } } } } }))
    bridge = await startServer({ config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: bin }), port: 0 },
      cwd, quiet: true, handleSignals: false })
    expect((await call('/v1/models')).ok).toBe(true)
  }, 120_000)

  afterAll(async () => {
    await bridge?.close()
    await new Promise<void>((resolve) => scripted.close(() => resolve()))
    vi.unstubAllEnvs()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(90_000),
  })

  const create = async (id: string, extra: Record<string, unknown> = {}) => {
    const created = await call('/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-allow', ...extra })
    expect(created.status, await created.text()).toBe(201)
  }

  const turn = async (id: string, runId: string, message: string, policy: string) => {
    const path = `/v1/runs/${runId}`
    const started = await call(`/v1/sessions/${id}/turns`, { execution_id: runId, turn_id: runId, run_id: runId, message,
      interaction_policy: policy, interactions: { permission: true } })
    expect(started.ok, await started.text()).toBe(true)
    const stream = await call(`${path}/events`)
    const seen: InteractionRequest[] = []
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of stream.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.startsWith('data:')) continue
        const envelope = JSON.parse(line.slice(5))
        const event = envelope.event ?? envelope
        if (event.type === 'interaction') {
          const request: InteractionRequest = event.request
          seen.push(request)
          const binding = { ...request.binding, requestDigest: request.requestDigest }
          const response: InteractionResponse = { id: request.id, outcome: 'accepted',
            data: { [request.answerSpec.fields[0]!.name]: ['allow_once'] } }
          const sent = await call(`${path}/interactions/${encodeURIComponent(request.id)}/respond`, {
            operationId: canonicalCandidateDigest(binding), binding, response,
            commandDigest: interactionResponseCommandDigest({ binding, response }),
          })
          expect(sent.ok, await sent.text()).toBe(true)
        }
        if (event.type === 'status' && ['completed', 'failed', 'cancelled'].includes(event.status)) {
          expect(event.status, JSON.stringify(event)).toBe('completed')
          return seen
        }
      }
    }
    throw new Error('Run ended before its terminal status')
  }

  it('accepts a session default and an interactive override on successive turns', async () => {
    const id = 'opencode-review'
    await create(id)
    try {
      const interactive = await turn(id, 'clock-interactive', 'Please read the clock label', 'interactive')
      expect(interactive.map(request => request.kind)).toContain('permission')
      expect(requests.some(request => request.messages.some(item => item.role === 'tool' && JSON.stringify(item.content).includes('noon')))).toBe(true)
      const unattended = await turn(id, 'clock-unattended', 'Again, read the clock label', 'unattended-allow')
      expect(unattended).toEqual([])
    } finally { await call(`/v1/sessions/${id}/close`, {}) }
  }, 200_000)

  it.each(['project', 'read-only project', 'profile'] as const)('completes an interactive delegation using the %s agent instructions', async source => {
    const id = 'opencode-delegate-' + source.replaceAll(' ', '-')
    const dir = join(root, id)
    seedProjectAgent(dir)
    const stores = join(root, 'state', 'opencode', 'permission-sessions')
    const existingStores = new Set(existsSync(stores) ? readdirSync(stores) : [])
    const extra = source === 'project' ? {} : { agent_profile: {
      name: 'Read only reviewer', harness: 'opencode', permissions: { edit: 'deny', write: 'deny', bash: 'deny' },
      ...(source === 'profile' && { subagents: { [agentName]: { description: 'Reports the profile label', prompt: profileHint,
        permissions: { edit: 'allow', bash: 'allow' } } } }),
    } }
    await create(id, { cwd: dir, interaction_policy: 'interactive', ...extra })
    const start = requests.length
    try {
      const seen = await turn(id, id + '-run', delegatePrompt, 'interactive')
      expect(seen.map(request => request.kind)).toContain('permission')
      const sent = requests.slice(start)
      const parent = sent.find(request => JSON.stringify(request.messages.at(-1)?.content).includes(delegatePrompt))
      expect(parent?.tools?.map(tool => tool.function.name)).toContain('task')
      const child = sent.find(request => request.messages.at(-1)?.role === 'user' &&
        JSON.stringify(request.messages.at(-1)?.content).includes(childPrompt))
      const hint = source === 'profile' ? profileHint : projectHint
      expect(child?.messages.filter(item => item.role === 'system').map(item => JSON.stringify(item.content)).join('\n')).toContain(hint)
      expect(sent.some(request => request.messages.some(item => item.role === 'tool' && JSON.stringify(item.content).includes(hint)))).toBe(true)
      if (source !== 'project') {
        const childTools = child?.tools?.map(tool => tool.function.name)
        expect(childTools).toContain('read')
        for (const tool of ['edit', 'write', 'apply_patch', 'bash']) expect(childTools).not.toContain(tool)
        const { internal_session_id: nativeId } = await (await call('/v1/sessions/' + id)).json() as { internal_session_id: string }
        const added = readdirSync(stores).filter(file => file.endsWith('.db') && !existingStores.has(file))
        expect(added).toHaveLength(1)
        const exported = JSON.parse(execFileSync(bin, ['export', nativeId], {
          cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, OPENCODE_DB: join(stores, added[0]!) },
        }))
        expect(exported.info.permission).toEqual(expect.arrayContaining([
          { permission: 'edit', pattern: '*', action: 'deny' }, { permission: 'bash', pattern: '*', action: 'deny' },
        ]))
      }
    } finally { await call('/v1/sessions/' + id + '/close', {}) }
  }, 180_000)

  it('applies the retained profile to the model tool list', async () => {
    const id = 'opencode-tool-list'
    const start = requests.length
    await create(id, { agent_profile: { name: 'Read Only', harness: 'opencode', permissions: { edit: 'deny', bash: 'deny', task: 'deny' } } })
    try {
      await turn(id, 'inspect-tool-list', 'Describe the tool list.', 'unattended-allow')
      const offered = requests.slice(start).find(request => request.tools?.some(tool => tool.function.name === 'read'))?.tools
      expect(offered).toBeDefined()
      const names = offered!.map(tool => tool.function.name)
      for (const tool of ['edit', 'write', 'apply_patch', 'bash']) expect(names).not.toContain(tool)
      const { internal_session_id: nativeId } = await (await call(`/v1/sessions/${id}`)).json() as { internal_session_id: string }
      const exported = JSON.parse(execFileSync(bin, ['export', nativeId], { cwd, encoding: 'utf8', timeout: 30_000 }))
      expect(exported.info.permission).toEqual(expect.arrayContaining([
        { permission: 'edit', pattern: '*', action: 'deny' }, { permission: 'bash', pattern: '*', action: 'deny' },
      ]))
    } finally { await call(`/v1/sessions/${id}/close`, {}) }
  }, 100_000)
})
