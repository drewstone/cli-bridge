import type { ChildProcess } from 'node:child_process'
import { on } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { DroidBackend } from '../src/backends/droid.js'
import type { NativeSession } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'

interface CatalogTool { llmId: string; category: string; currentlyAllowed: boolean }

/** Read the catalog held by the running native session, without any preview overrides or model call. */
async function catalog(child: ChildProcess, depth: number): Promise<CatalogTool[]> {
  const lines = createInterface({ input: child.stdout! })
  const frames = on(lines, 'line', { signal: AbortSignal.timeout(15_000) })
  const id = `catalog-${depth}`
  try {
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', type: 'request', id, factoryApiVersion: '1.0.0',
      factoryProtocolVersion: '1.350.0', method: 'droid.list_tools', params: { depth } }) + '\n')
    for await (const [line] of frames) {
      const frame = JSON.parse(String(line))
      if (frame.id !== id || frame.type !== 'response') continue
      expect(frame.error).toBeUndefined()
      expect(Array.isArray(frame.result?.tools)).toBe(true)
      return frame.result.tools
    }
    throw new Error('Droid closed its tool catalog')
  } finally {
    lines.close()
  }
}

const bin = process.env.DROID_BIN
it.skipIf(!bin)('applies a read-only profile to the parent and child tool catalogs', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'droid-catalog-'))
  let session: NativeSession | undefined
  try {
    await mkdir(join(cwd, '.factory'))
    await writeFile(join(cwd, '.factory', 'settings.json'), JSON.stringify({ customModels: [{
      id: 'custom:catalog', model: 'catalog', displayName: 'Catalog', baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'local-fixture', provider: 'generic-chat-completion-api',
    }] }))
    let child: ChildProcess | undefined
    const backend = new DroidBackend({ bin: bin!, timeoutMs: 30_000, jailEnv: { BRIDGE_JAIL_MODE: 'off' },
      spawner: async (binary, args, options) => {
        const spawned = await hostSpawner(binary, args, { ...options,
          env: { ...options.env, FACTORY_HOME_OVERRIDE: cwd, FACTORY_AIRGAP_ENABLED: 'true' },
          envPassthroughKeys: ['FACTORY_HOME_OVERRIDE', 'FACTORY_AIRGAP_ENABLED'],
        })
        child = spawned.child
        return spawned
      } })
    session = await backend.startNativeSession({ model: 'factory-droids/custom:catalog', messages: [], cwd,
      agent_profile: { name: 'review', permissions: { edit: 'deny', write: 'deny', bash: 'deny' } },
    }, null)
    for (const depth of [0, 1]) {
      const tools = await catalog(child!, depth)
      expect(tools.some(tool => tool.llmId === 'Read' && tool.currentlyAllowed)).toBe(true)
      const writable = tools.filter(tool => ['edit', 'execute'].includes(tool.category) && tool.currentlyAllowed)
      expect(writable.map(tool => tool.llmId)).toEqual([])
    }
  } finally {
    try { await session?.close() } finally { await rm(cwd, { recursive: true, force: true }) }
  }
}, 90_000)
