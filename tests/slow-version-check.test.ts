import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { rememberedVerdict } from '../src/backends/health.js'
import type { Backend, BackendHealth } from '../src/backends/types.js'
import { collectModels, mountModels } from '../src/routes/models.js'

afterEach(() => { vi.unstubAllEnvs() })

/** A runner whose version check takes `ms`, or ends when it is stopped. */
function slowRunner(ms: number) {
  vi.stubEnv('BRIDGE_HEALTH_PROBE_TIMEOUT_MS', '20')
  let settle = (_outcome: string): void => {}
  const outcome = new Promise<string>((resolve) => { settle = resolve })
  const backend = {
    name: 'codex',
    async health(signal?: AbortSignal): Promise<BackendHealth> {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms)
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      settle(signal?.aborted ? 'stopped' : 'finished')
      return { name: 'codex', state: 'ready', version: '1.0.0' }
    },
  } as unknown as Backend
  const deps = { registry: { all: () => [backend] }, describe: async () => [] } as unknown as Parameters<typeof mountModels>[1]
  return { backend, deps, outcome }
}

it('lets a slow version check finish after the Bridge listed the models without it', async () => {
  const { backend, deps, outcome } = slowRunner(200)
  const app = new Hono()
  mountModels(app, deps)
  expect(await (await app.request('/v1/models')).json()).toEqual({ object: 'list', data: [] })
  expect(rememberedVerdict(backend)?.health.state).toBe('error')
  expect(await outcome).toBe('finished')
  await vi.waitFor(() => { expect(rememberedVerdict(backend)?.health).toMatchObject({ state: 'ready', version: '1.0.0' }) })
})

it('stops that check when the Bridge closes', async () => {
  const { deps, outcome } = slowRunner(60_000)
  const app = new Hono()
  const models = mountModels(app, deps)
  await app.request('/v1/models')
  await models.close()
  expect(await outcome).toBe('stopped')
})

it('stops a slow version check when a one-shot listing answers', async () => {
  const { deps, outcome } = slowRunner(60_000)
  expect(await collectModels(deps)).toEqual([])
  expect(await outcome).toBe('stopped')
})
