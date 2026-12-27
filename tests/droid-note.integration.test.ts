import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { canonicalCandidateDigest, interactionResponseCommandDigest } from '@tangle-network/agent-interface'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

describe('Factory Droid note decisions over the Bridge', () => {
  let root: string
  let bridge: BridgeServer
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'droid-note-'))
    const bin = join(root, 'droid')
    await copyFile(new URL('./fixtures/droid-note-wire.cjs', import.meta.url), bin)
    await chmod(bin, 0o700)
    bridge = await startServer({ cwd: root, quiet: true, handleSignals: false, config: {
      ...loadConfig({ BRIDGE_BACKENDS: 'factory-droids', DROID_BIN: bin, BRIDGE_HOST: '127.0.0.1',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' }), port: 0,
    } })
  })
  afterAll(async () => {
    try { await bridge?.close() } finally { await rm(root, { recursive: true, force: true }) }
  })
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${bridge.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  const runText = async (runId: string, onInteraction?: (request: Record<string, any>) => Promise<void>) => {
    const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { signal: AbortSignal.timeout(20_000) })
    let text = ''
    for await (const line of createInterface({ input: Readable.fromWeb(response.body!) })) {
      if (!line.startsWith('data:')) continue
      const event = JSON.parse(line.slice(5)) as Record<string, any>
      const inner = event.event ?? event
      if (inner.type === 'status' && ['completed', 'failed', 'cancelled'].includes(inner.status)) break
      if (inner.type === 'interaction') await onInteraction?.(inner.request)
      if (inner.type === 'message.part.updated' && inner.part?.type === 'text' && typeof inner.delta === 'string') text += inner.delta
    }
    return text
  }

  it.each(['approved', 'declined', 'unattended'] as const)('delivers the %s note decision', async (choice) => {
    const id = `note-${choice}`, cwd = join(root, id), runId = `${id}-run`
    await mkdir(cwd)
    const created = await post('/v1/sessions', { id, model: 'factory-droids', cwd,
      interaction_policy: choice === 'unattended' ? 'unattended-allow' : 'interactive' })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    try {
      const turn = await post(`/v1/sessions/${id}/turns`, { message: 'Review the note', turn_id: id, execution_id: `${id}-exec`, run_id: runId,
        interactions: { permission: true, plan: true, question: true } })
      expect(turn.status, JSON.stringify(turn.body)).toBeLessThan(300)
      const seen: string[] = []
      const reply = await runText(runId, async (request) => {
        seen.push(request.kind)
        expect(choice).not.toBe('unattended')
        const field = request.answerSpec.fields[0].name
        const data = { [field]: request.kind === 'question' ? 'meeting note' : [request.kind === 'plan' ? 'approve' : choice === 'approved' ? 'allow_once' : 'deny'] }
        const response = { id: String(request.id), outcome: 'accepted' as const, data }
        const binding = { ...request.binding, requestDigest: request.requestDigest }
        const answer = await post(`/v1/runs/${runId}/interactions/${encodeURIComponent(request.id)}/respond`, {
          binding, response, operationId: canonicalCandidateDigest(binding), commandDigest: interactionResponseCommandDigest({ binding, response }),
        })
        expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300)
      })
      expect(seen).toEqual(choice === 'unattended' ? [] : ['question', 'plan', 'permission'])
      expect(reply).toBe(choice === 'declined' ? 'Declined' : 'Saved')
      const note = join(cwd, 'note.txt')
      if (choice === 'declined') expect(existsSync(note)).toBe(false)
      else expect(await readFile(note, 'utf8')).toBe(choice === 'unattended' ? 'default note' : 'meeting note')
    } finally {
      await post(`/v1/sessions/${id}/close`, {})
    }
  }, 30_000)

})
