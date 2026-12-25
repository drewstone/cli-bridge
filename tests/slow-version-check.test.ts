import { afterEach, expect, it, vi } from 'vitest'
import { rememberedVerdict } from '../src/backends/health.js'
import type { Backend, BackendHealth } from '../src/backends/types.js'
import { collectModels } from '../src/routes/models.js'

afterEach(() => { vi.unstubAllEnvs() })

it('lets a slow version check finish after the model listing answered without it', async () => {
  vi.stubEnv('BRIDGE_HEALTH_PROBE_TIMEOUT_MS', '20')
  let settle = (_outcome: string): void => {}
  const outcome = new Promise<string>((resolve) => { settle = resolve })
  const backend = {
    name: 'codex',
    async health(signal?: AbortSignal): Promise<BackendHealth> {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200)
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      settle(signal?.aborted ? 'stopped' : 'finished')
      return { name: 'codex', state: 'ready', version: '1.0.0' }
    },
  } as unknown as Backend
  const deps = { registry: { all: () => [backend] }, describe: async () => [] } as unknown as Parameters<typeof collectModels>[0]

  expect(await collectModels(deps)).toEqual([])
  expect(rememberedVerdict(backend)?.health.state).toBe('error')
  expect(await outcome).toBe('finished')
  await vi.waitFor(() => { expect(rememberedVerdict(backend)?.health).toMatchObject({ state: 'ready', version: '1.0.0' }) })
})
