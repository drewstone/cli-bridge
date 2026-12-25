import { afterEach, expect, it, vi } from 'vitest'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { fetchProfileResources } from '../src/profile-resources.js'

afterEach(() => { vi.unstubAllGlobals() })

const profile = (path: string): AgentProfile => ({
  name: 'refused-resource',
  resources: { files: [{ path: 'notes.md', resource: { kind: 'github', repository: 'drewstone/cli-bridge', ref: 'main', path } }] },
}) as AgentProfile

/** Answers each fetch with the next status; the last one repeats. */
function answers(...statuses: number[]) {
  const stub = vi.fn(async () => {
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!
    return new Response(status === 200 ? 'notes' : 'refused', { status })
  })
  vi.stubGlobal('fetch', stub)
  return stub
}

it('fetches a profile file again when GitHub briefly refuses it', async () => {
  const fetched = answers(503, 429, 200)
  await fetchProfileResources(profile('briefly-refused.md'), new AbortController().signal)
  expect(fetched).toHaveBeenCalledTimes(3)
})

it('asks once for a file that does not exist, and stops asking for one GitHub keeps refusing', async () => {
  const missing = answers(404)
  await expect(fetchProfileResources(profile('missing.md'), new AbortController().signal)).rejects.toThrow('404')
  expect(missing).toHaveBeenCalledTimes(1)
  const refused = answers(503)
  await expect(fetchProfileResources(profile('refused.md'), new AbortController().signal)).rejects.toThrow('503')
  expect(refused).toHaveBeenCalledTimes(4)
})

it('stops waiting when the request is aborted', async () => {
  answers(503)
  const controller = new AbortController()
  const pending = fetchProfileResources(profile('aborted.md'), controller.signal)
  setTimeout(() => controller.abort(), 50)
  await expect(pending).rejects.toMatchObject({ code: 'aborted' })
})
