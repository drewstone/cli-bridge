import { existsSync } from 'node:fs'
import { canonicalCandidateDigest, interactionResponseCommandDigest } from '@tangle-network/agent-interface'
import { expect } from 'vitest'

export async function approveFileWrite(bridge: string, run: string, marker: string): Promise<void> {
  const url = bridge + '/v1/runs/' + run
  const events = await fetch(url + '/events', { signal: AbortSignal.timeout(45_000) })
  const reader = events.body!.getReader(), decoder = new TextDecoder()
  let buffer = '', asked = false
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    buffer += decoder.decode(next.value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()!
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const frame = JSON.parse(line.slice(5))
      const event = frame.event ?? frame
      if (event.type !== 'interaction') continue
      expect(existsSync(marker)).toBe(false)
      asked = true
      const request = event.request
      const binding = { ...request.binding, requestDigest: request.requestDigest }
      const response = { id: request.id, outcome: 'accepted' as const, data: { grant: ['allow_once'] } }
      const answer = { operationId: canonicalCandidateDigest(binding), binding, response,
        commandDigest: interactionResponseCommandDigest({ binding, response }) }
      const sent = await fetch(url + '/interactions/' + encodeURIComponent(request.id) + '/respond', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(answer),
      })
      expect(sent.ok, await sent.text()).toBe(true)
    }
  }
  expect(asked).toBe(true)
}
