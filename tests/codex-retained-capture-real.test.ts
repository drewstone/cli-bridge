/** The pinned app-server, a confined workspace and a loopback Responses endpoint. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CodexBackend } from '../src/backends/codex.js'
import { BackendRegistry } from '../src/backends/registry.js'
import { hostSpawner } from '../src/executors/host.js'
import { hostRequestJail } from '../src/jail/host-request.js'
import { LinuxBwrapJail } from '../src/jail/linux-bwrap.js'
import { RunRegistry } from '../src/runs/registry.js'
import { ensurePrivateDataDirectory } from '../src/runtime/single-instance.js'
import { RetainedSessionService } from '../src/sessions/retained.js'
import { SessionStore } from '../src/sessions/store.js'

const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

it.skipIf(!new LinuxBwrapJail().isAvailable())('commits two app-server journal prefixes before the one real process exit', async () => {
  const require = createRequire(import.meta.url)
  const vendor = createRequire(require.resolve('@openai/codex/package.json')).resolve('@openai/codex-linux-' + process.arch + '/package.json')
  const bin = join(dirname(vendor), 'vendor', process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl', 'bin', 'codex')
  const parent = ensurePrivateDataDirectory(join(homedir(), '.cache', 'cli-bridge-native-conformance'))
  const root = await mkdtemp(join(parent, 'codex-journal-'))
  const cwd = join(root, 'workspace'), spool = join(root, 'spool'), home = join(root, 'home')
  for (const path of [home, cwd, spool]) await mkdir(path, { mode: 0o700 })
  let calls = 0
  const server = createServer((req, res) => {
    req.resume()
    if (!req.url?.endsWith('/responses') || req.method !== 'POST') return res.writeHead(404).end()
    const id = 'answer-' + (++calls)
    const response = { id, usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } }
    const item = { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: id }] }
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    for (const event of [{ type: 'response.created', response }, { type: 'response.output_item.done', item }, { type: 'response.completed', response }])
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    res.end()
  })
  const store = new SessionStore(join(root, 'state'))
  const runs = new RunRegistry({ replayRetentionMs: 60_000, identityRetentionMs: 60_000 })
  let service: RetainedSessionService | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback endpoint')
    vi.stubEnv('HOME', home)
    vi.stubEnv('CODEX_HOME', home)
    vi.stubEnv('TANGLE_API_KEY', 'test-loopback-only')
    vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'http://127.0.0.1:' + address.port + '/v1')
    const registry = new BackendRegistry().register(new CodexBackend({ bin, timeoutMs: 60_000, spawner: hostSpawner }))
    service = new RetainedSessionService({ store, registry, runs, rawCaptureDir: spool, resolveNativeJail(request, backend) {
      const jail = hostRequestJail(request, backend, { BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_BACKEND: 'bwrap', BRIDGE_JAIL_NETWORK: 'none' })
      if (!jail) throw new Error('Expected filesystem jail')
      jail.hostLoopbackPorts = [address.port]
      return jail
    } })
    const id = 'journal'
    await service.create({ id, cwd, model: 'codex/openai/gpt-5.5', interaction_policy: 'unattended-allow',
      agent_profile: { name: 'worker', harness: 'codex', prompt: { instructions: ['Answer the request.'] } } })
    let previous: Buffer = Buffer.alloc(0)
    let processId: string | undefined
    for (const n of [1, 2]) {
      const runId = 'turn-' + n
      await service.beginTurn(id, { run_id: runId, message: 'question-' + n })
      const run = await runs.get(runId)!.whenTerminal()
      expect(run.status).toBe('done')
      const capture = run.nativeCapture
      if (capture?.status !== 'retained') throw new Error('Missing native journal: ' + JSON.stringify(capture))
      const manifest = await readFile(capture.path)
      expect(digest(manifest)).toBe(capture.sha256)
      const { bridge, nativeSessions: [copy] } = JSON.parse(manifest.toString())
      expect(bridge).toMatchObject({ runId, requestDigest: run.requestDigest, sessionId: id, familyVerified: true,
        journal: { offset: previous.length, prefixSha256: digest(previous) }, nativeStore: { basis: 'host-jail', harness: 'codex' } })
      expect(copy.copy).toBe('snapshot')
      processId ??= bridge.processIds[0]
      expect(bridge.processes).toEqual([{ captureId: processId, pid: copy.process.pid, closedAt: null,
        observedAt: expect.any(String), exitCode: null, signal: null }])
      const body = await readFile(join(spool, bridge.files[0].payload))
      expect(body.subarray(0, previous.length)).toEqual(previous)
      expect(body.subarray(previous.length).toString()).toContain('answer-' + n)
      previous = body
    }
    expect(calls).toBe(2)
    await service.close(id)
    const names = (await readdir(spool)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
    expect(names).toHaveLength(1)
    const receipt = JSON.parse(await readFile(join(spool, names[0]!), 'utf8'))
    expect(receipt.processes[0]).toMatchObject({ captureId: processId, closedAt: expect.any(String) })
    expect(receipt.latestSnapshot.runId).toBe('turn-2')
  } finally {
    await service?.shutdown()
    await runs.shutdown()
    store.close()
    server.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
}, 130_000)
