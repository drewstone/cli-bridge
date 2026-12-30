/**
 * A profiled OpenCode turn on a clean config home through the real bridge. Each such turn loads the bridge's signal
 * plugin from a fresh private config directory, and OpenCode waits for its own install of `@opencode-ai/plugin` into
 * every config directory before a plugin turn starts: 208 s cold against 8.8 s with the package in place (beelink2
 * gate beelink2-2e8cb45f2bca8dfb35992fbee2590dc4). The bridge installs it once with npm and links each turn to it,
 * starting when the model listing's health probe reads OpenCode's version, so the first turn finds it in place.
 * The model is a local recording endpoint, so the time is the runner's start, not a provider's.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'
import { OpencodeBackend } from '../src/backends/opencode.js'
import { pluginPackageReady, prepareOpencodePluginPackage } from '../src/backends/opencode-plugin-deps.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'

/** Twice the measured warm turn with the package in place, and far under OpenCode's own cold installs. */
const FIRST_TURN_BUDGET_MS = 60_000

function sse(text: string): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }],
  })
  return `data: ${JSON.stringify(chunk({ role: 'assistant', content: text }, null))}\n\n`
    + `data: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`
}

describe.skipIf(!ENABLED)('a profiled opencode turn on a clean config home', () => {
  let server: Server
  let baseURL: string
  const scratch = mkdtempSync(join(tmpdir(), 'opencode-plugin-deps-real-'))
  const saved = { ...process.env }

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(sse('OK'))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    process.env.XDG_CONFIG_HOME = join(scratch, 'config')
    process.env.XDG_DATA_HOME = join(scratch, 'data')
    process.env.XDG_CACHE_HOME = join(scratch, 'cache')
    process.env.XDG_STATE_HOME = join(scratch, 'state')
    // A new machine's home, so its npm cache is empty: the gate's warm one hides OpenCode's cold installs, and the
    // bridge passes a runner HOME but not npm's own settings.
    process.env.HOME = join(scratch, 'home')
    mkdirSync(process.env.HOME, { recursive: true })
  })

  afterAll(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  })

  it('installs the plugin package while setup reads the catalog, starts turns without waiting, and keeps the install', async () => {
    const provider = 'plugin-deps'
    const key = 'key-plugin-deps'
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      enabled_providers: [provider],
      agent: { title: { disable: true } },
      provider: { [provider]: { npm: '@ai-sdk/openai-compatible', name: provider, options: { baseURL, apiKey: key },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    const cwd = mkdtempSync(join(scratch, 'work-'))
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(scratch, 'bridge'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const turn = async (): Promise<number> => {
      const started = Date.now()
      const res = await fetch(`${bridge.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        // A profile gives the turn a private config directory with the bridge's plugin, as agent-runtime always does.
        body: JSON.stringify({ model: `opencode/${provider}/m`, cwd, messages: [{ role: 'user', content: 'Reply OK.' }],
          agent_profile: { name: 'plain', harness: 'opencode' } }),
      })
      expect(res.ok, await res.text()).toBe(true)
      return Date.now() - started
    }
    const global = join(scratch, 'config', 'opencode')
    try {
      // Setup lists the models first, as Braid does; that probe reads the installed OpenCode's version.
      const models = await fetch(`${bridge.url}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
      expect(models.ok, await models.text()).toBe(true)
      // Before any turn: a person reading the setup screen gives the install this time, and the first turn none.
      const deadline = Date.now() + FIRST_TURN_BUDGET_MS
      while (!pluginPackageReady(global) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250))
      expect(pluginPackageReady(global), 'the listing started no install of the plugin package').toBe(true)
      const first = await turn()
      expect(first, `first profiled turn took ${first} ms`).toBeLessThan(FIRST_TURN_BUDGET_MS)

      const installed = JSON.parse(readFileSync(join(global, 'node_modules', '@opencode-ai', 'plugin', 'package.json'), 'utf8')) as { version: string }
      expect(installed.version).toBe(execFileSync(BIN, ['--version'], { encoding: 'utf8' }).trim())
      // The turn's private directory is gone, and removing its link left the shared install in place.
      expect(lstatSync(join(global, 'node_modules')).isDirectory()).toBe(true)

      const second = await turn()
      expect(second, `second profiled turn took ${second} ms`).toBeLessThan(FIRST_TURN_BUDGET_MS)
    } finally {
      await bridge.close()
    }
  }, 300_000)

  it('finishes the last listing’s install before its home goes away and leaves a shared turn intact', async () => {
    const previous = process.env.XDG_CONFIG_HOME
    const writer = channel('child_process')
    const installs: ChildProcess[] = []
    const closed = new Set<ChildProcess>()
    const observe = (message: unknown) => {
      const child = (message as { process: ChildProcess }).process
      child.once('close', () => closed.add(child))
      // Node publishes the child just before it assigns the arguments.
      queueMicrotask(() => {
        if (child.spawnargs?.some(arg => arg.startsWith('@opencode-ai/plugin@'))) installs.push(child)
      })
    }
    writer.subscribe(observe)
    try {
      for (const turn of [false, true]) {
        process.env.XDG_CONFIG_HOME = mkdtempSync(join(scratch, 'listing-'))
        const backend = () => new OpencodeBackend({ bin: BIN, timeoutMs: 30_000 })
        const a = backend()
        const b = backend()
        const start = installs.length
        try {
          const [first, second] = await Promise.all([a.health(), b.health()])
          expect([first.state, second.state]).toEqual(['ready', 'ready'])
          expect(installs.length - start, 'one installer for the new home').toBe(1)
          await a.close()
          const ready = turn && prepareOpencodePluginPackage(second.version, process.env)
          await Promise.all([b.close(), b.close()])
          expect(closed.has(installs[start]!), 'npm still writing to the released home').toBe(true)
          if (turn) expect(await ready).toBe(true)
          expect(installs.length - start).toBe(1)
        } finally {
          await Promise.all([a.close(), b.close()])
        }
      }
    } finally {
      writer.unsubscribe(observe)
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
    }
  }, 150_000)
})
