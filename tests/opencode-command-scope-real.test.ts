/** Native OpenCode decides when a tool times out. The session stays alive while
 * the next model request checks that the timed-out tool has lost its descendants. */
import { execFile, spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { hostRequestJail } from '../src/jail/host-request.js'
import { LinuxBwrapJail, registerJailReadable } from '../src/jail/index.js'

const jail = new LinuxBwrapJail()
const bin = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const enabled = existsSync(bin) && jail.isAvailable() && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'

it.skipIf(!enabled)('offline OpenCode releases detached children on timeout while sibling tools and the session continue', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'offline-shell-')))
  const project = process.env.CLI_BRIDGE_TEST_NPM_PROJECT
  let requests = 0, lockFree = false
  const commands = [
    { command: "setsid sh -c 'trap \"\" TERM; exec 3>lock; flock -n 3 || exit 2; echo ready > started; sleep 40' </dev/null >/dev/null 2>&1 & wait", timeout: 3_000 },
    { command: 'sleep 4 && echo done > sibling', timeout: 16_000 },
    { command: project ? 'npm ci --ignore-scripts --no-audit --no-fund' : 'npm view @opencode-ai/plugin version', timeout: 18_000 },
  ]
  const peer = createServer(async (req, res) => {
    let buf = ''
    for await (const chunk of req) buf += chunk
    if (req.url !== '/v1/chat/completions' || ++requests > 2) { res.writeHead(400).end(); return }
    const answered = JSON.parse(buf).messages.filter((m: { role: string }) => m.role === 'tool')
    if (answered.length === commands.length && existsSync(join(cwd, 'started'))) {
      lockFree = spawnSync('flock', ['-n', join(cwd, 'lock'), 'true'], { timeout: 3_000 }).status === 0
    }
    const tools = commands.map(({ command, timeout }, index) => ({ index, id: 'call_' + index, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command, timeout, description: 'Check isolated tool lifetime' }) } }))
    const frame = (delta: unknown, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'completion', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frame({ role: 'assistant', ...(answered.length ? { content: 'finished' } : { tool_calls: tools }) }, null)
      + frame({}, answered.length ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
  })
  try {
    if (project) for (const file of ['package.json', 'package-lock.json']) await copyFile(join(project, file), join(cwd, file))
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve))
    const port = (peer.address() as AddressInfo).port
    const req = { cwd, mode: 'byob' as const, model: 'opencode/test-shell/m', messages: [{ role: 'user' as const, content: 'run' }] }
    const env = { BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_NETWORK: 'none' }
    const spec = hostRequestJail(req, 'opencode', { ...env, BRIDGE_JAIL_OFFLINE_TOOLS: '1' })!
    spec.hostLoopbackPorts = [port]
    spec.authSources = []
    registerJailReadable(spec, bin)
    const options = { baseURL: 'http://127.0.0.1:' + port + '/v1', apiKey: 'loopback' }
    const provider = { 'test-shell': { npm: '@ai-sdk/openai-compatible', name: 'test-shell', options, models: { m: { name: 'm', tool_call: true } } } }
    const config = { provider, enabled_providers: ['test-shell'], agent: { title: { disable: true } }, autoupdate: false }
    const path = dirname(process.execPath) + ':/usr/bin:/bin'
    const wrap = await jail.wrap(bin, ['run', '--format', 'json', '-m', 'test-shell/m', '--title', 'Local proof', 'Check tools'], spec)
    try {
      const { stdout } = await promisify(execFile)(wrap.bin, wrap.args, { cwd, timeout: 90_000, killSignal: 'SIGKILL',
        env: { PATH: path, LANG: 'C.UTF-8', OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
          OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1' } })
      const events = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line).part)
      const result = (id: number) => events.find(part => part?.type === 'tool' && part.callID === 'call_' + id)?.state
      expect(result(0)?.metadata.exit, stdout).toBeNull()
      expect(result(1)?.metadata.exit).toBe(0)
      expect(result(2)?.metadata.exit).toBe(1)
      expect(result(2)?.output).toContain('ENOTCACHED')
      expect(await readFile(join(cwd, 'sibling'), 'utf8')).toBe('done\n')
      expect(requests).toBe(2)
      expect(lockFree).toBe(true)
    } finally { await wrap.cleanup?.() }
    const connected = hostRequestJail(req, 'opencode', { ...env, BRIDGE_JAIL_NETWORK: 'relay', BRIDGE_JAIL_RELAY_ALLOW: 'registry.npmjs.org' })!
    connected.authSources = []
    const control = await jail.wrap('npm', ['config', 'get', 'offline'], connected)
    try {
      const { stdout } = await promisify(execFile)(control.bin, control.args, { cwd, timeout: 20_000,
        env: { PATH: path, npm_config_update_notifier: 'false' } })
      expect(stdout.trim()).toBe('false')
    } finally { await control.cleanup?.() }
  } finally {
    peer.closeAllConnections()
    await new Promise<void>(resolve => peer.close(() => resolve()))
    await rm(cwd, { recursive: true, force: true })
  }
}, 120_000)
