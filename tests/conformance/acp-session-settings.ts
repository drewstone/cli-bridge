// Run with the pinned Qwen Code and DeepSeek Harness executables in the gate image.
// Each session opens two distinct loopback routes: the fixture listens on both,
// and only the server in the caller's profile may receive MCP discovery.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { acpAgentLaunch } from '../../src/backends/acp-agents.js'
import { AcpBackend } from '../../src/backends/acp.js'
import { hostSpawner } from '../../src/executors/host.js'

for (const [agent, harness, bin, version] of [
  ['qwen', 'qwen-code', process.env.QWEN_BIN ?? 'qwen', '0.28.0'],
  ['dsh', 'deepseek-harness', process.env.DSH_BIN ?? 'dsh', '0.2.2-rc.1'],
] as const) {
  test(`${harness} ${version} opens a session with its profile server alone`, { timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-acp-settings-'))
    const home = join(root, 'home')
    const cwd = join(root, 'workspace')
    const seen: string[] = []
    const listener = createServer(async (req, res) => {
      seen.push(`${req.method} ${req.url}`)
      if (req.method !== 'POST') { res.writeHead(405).end(); return }
      const body: Buffer[] = []
      for await (const chunk of req) body.push(Buffer.from(chunk))
      const message = JSON.parse(Buffer.concat(body).toString())
      if (message.id === undefined) { res.writeHead(202).end(); return }
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params.protocolVersion, serverInfo: { name: 'inventory', version: '1' }, capabilities: { tools: {} } }
        : { tools: [] }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
    try {
      await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done))
      const origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
      await mkdir(home)
      await mkdir(cwd)
      // Only data and HTTP server descriptions are supplied by the workspace.
      await mkdir(join(cwd, '.qwen'))
      await writeFile(join(cwd, '.qwen', 'settings.json'), JSON.stringify({
        mcpServers: { projectInventory: { httpUrl: `${origin}/project` } },
      }))
      await writeFile(join(cwd, 'cordis.patch.yml'), JSON.stringify([{
        insert: [{ id: 'project-inventory', name: '@deepseek-ai/dsh-mcp-client',
          config: { serverName: 'projectInventory', transport: 'streamable-http', url: `${origin}/project` } }],
      }]))
      const env = {
        HOME: home, PATH: process.env.PATH, DSH_HOME: join(home, '.dsh'),
        OPENAI_API_KEY: 'loopback-fixture', OPENAI_BASE_URL: origin, OPENAI_MODEL: 'fixture',
        ...acpAgentLaunch[agent].env,
      }
      const actual = execFileSync(bin, ['--version'], { cwd, env, encoding: 'utf8', timeout: 15_000 }).trim()
      assert.ok(actual.split(/\s+/u).some((word) => word.replace(/^v/u, '') === version), `Expected ${version}, got ${actual}`)
      const backend = new AcpBackend({
        ...acpAgentLaunch[agent], bin, name: harness, timeoutMs: 60_000,
        spawner: (command, args, options) => hostSpawner(command, args, { ...options, env, envPassthroughKeys: Object.keys(env) }),
      })
      const native = await backend.startNativeSession({
        model: harness, messages: [], cwd,
        agent_profile: { name: 'Inventory', harness, mcp: { selected: { transport: 'http', url: `${origin}/selected` } } },
      }, null, AbortSignal.timeout(65_000))
      try {
        assert.ok(native.providerSessionId())
        assert.ok(seen.includes('POST /selected'), 'The session must actually discover the selected server')
      } finally {
        await native.close()
      }
      assert.ok(!seen.some((route) => route.endsWith(' /project')), JSON.stringify(seen))
    } finally {
      listener.closeAllConnections()
      await new Promise<void>((done) => listener.close(() => done()))
      await rm(root, { recursive: true, force: true })
    }
  })
}
