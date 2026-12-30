/** Public retained API, jailed OpenCode and the real admission and subscription proxy. Only the model is local. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { expect, it, vi } from 'vitest'
import { LinuxBwrapJail } from '../src/jail/index.js'
import { exportBoundOpenCodeFamily } from '../src/executors/native-opencode-export.js'
import { OPENCODE_ZAI_PLAN_ENDPOINT } from '../src/opencode-native-catalog.mjs'
import { loadConfig, startServer } from '../src/server.js'

const bin = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const enabled = existsSync(bin) && new LinuxBwrapJail().isAvailable() && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

it.skipIf(!enabled)('retains each jailed OpenCode turn before its terminal event and seals the one runner on close', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-capture-')))
  const cwd = join(root, 'work'), spool = join(root, 'spool'), data = join(root, 'data')
  const credential = randomUUID()
  const model = 'glm-5.3-flash'
  let answers = 0
  const local = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.headers.authorization !== 'Bearer ' + credential || JSON.parse(body).model !== model) {
      res.writeHead(400).end()
      return
    }
    const frame = (delta: unknown, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'completion', object: 'chat.completion.chunk', created: 0, model,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frame({ role: 'assistant', content: 'ack-' + (++answers) }, null) + frame({}, 'stop') + 'data: [DONE]\n\n')
  })
  try {
    await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve))
    const send = globalThis.fetch
    vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => {
      const [input, init] = args
      const endpoint = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      if (endpoint.href === OPENCODE_ZAI_PLAN_ENDPOINT + '/chat/completions')
        return send('http://127.0.0.1:' + (local.address() as AddressInfo).port, init)
      if (endpoint.hostname !== '127.0.0.1') throw new Error('Only loopback requests are permitted')
      return send(...args)
    })
    for (const [key, value] of Object.entries({ HOME: root, XDG_DATA_HOME: data, XDG_CACHE_HOME: join(root, 'cache'),
      XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1' })) vi.stubEnv(key, value)
    vi.stubEnv('BRIDGE_RAW_CAPTURE_DIR', undefined)
    await Promise.all([mkdir(cwd), mkdir(spool, { mode: 0o700 }), mkdir(join(data, 'opencode'), { recursive: true })])
    await writeFile(join(data, 'opencode', 'auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key: credential } }), { mode: 0o600 })
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: 'local', BRIDGE_DATA_DIR: join(root, 'bridge'),
      BRIDGE_RAW_CAPTURE_DIR: spool, BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: bin, BRIDGE_SUBSCRIPTIONS_ONLY: '1',
      BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_FALLBACK: 'deny', BRIDGE_JAIL_NETWORK: 'relay' })
    const start = () => startServer({ config: { ...config, port: 0 }, cwd, quiet: true, handleSignals: false })
    let bridge = await start()
    const get = async (path: string, body?: unknown) => {
      const response = await fetch(bridge.url + '/v1/' + path, {
        headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(150_000),
      })
      const text = await response.text()
      expect(response.ok, text).toBe(true)
      return path.endsWith('/events') ? text : JSON.parse(text)
    }
    try {
      await get('sessions', { id: 'owned', cwd, model: 'opencode/zai-coding-plan/' + model, interaction_policy: 'unattended-allow',
        agent_profile: { name: 'worker', harness: 'opencode', prompt: { instructions: ['Acknowledge the request.'] } } })
      const captures = []
      let processId: string | undefined
      let previousMessage: string | undefined
      for (const turn of [1, 2]) {
        const runId = 'graph-turn-' + turn
        await get('sessions/owned/turns', { run_id: runId, message: 'question-' + turn })
        expect(await get('runs/' + runId + '/events')).toContain('completed')
        const run = await get('runs/' + runId)
        expect(run.status).toEqual('done')
        expect(run.nativeCapture, run.nativeCapture?.reason).toMatchObject({ status: 'retained' })
        const bytes = await readFile(run.nativeCapture.path)
        expect(digest(bytes)).toEqual(run.nativeCapture.sha256)
        const { bridge: metadata, nativeSessions: [copy] } = JSON.parse(bytes.toString())
        expect(metadata).toMatchObject({ runId, requestDigest: run.requestDigest, sessionId: 'owned', familyVerified: true,
          nativeStore: { basis: 'host-jail', harness: 'opencode' } })
        expect(copy.copy).toBe('snapshot')
        expect(copy.process.pid).toBeGreaterThan(0)
        expect(copy.process.exitedAt).toBeNull()
        processId ??= metadata.processIds[0]
        expect(metadata.processes).toEqual([{ captureId: processId, pid: copy.process.pid, closedAt: null,
          observedAt: expect.any(String), exitCode: null, signal: null }])
        const payload = await readFile(join(spool, metadata.files[0].payload))
        expect(digest(payload)).toEqual(metadata.files[0].retainedSha256)
        expect(payload.toString()).toContain('question-' + turn)
        expect(payload.toString()).toContain('ack-')
        expect(payload.toString()).not.toContain(credential)
        expect(JSON.parse(payload.toString()).messages.at(-1).info.id).toBe(metadata.messageId)
        if (previousMessage) {
          const home = await open(cwd, 'r')
          try {
            await expect(exportBoundOpenCodeFamily({
              home, uid: (await home.stat()).uid, cwd, nativeExecutable: bin,
              relativeStore: relative(cwd, metadata.nativeStore.root), database: metadata.nativeStore.database,
              nativeSessionId: copy.nativeSessionId, messageId: previousMessage,
            })).rejects.toMatchObject({ reason: 'native-opencode-message-mismatch' })
          } finally { await home.close() }
        }
        previousMessage = metadata.messageId
        captures.push(run.nativeCapture)
      }
      expect(captures[0].sha256).not.toBe(captures[1].sha256)
      await get('sessions/owned/close', {})
      const frames = (await readFile(join(spool, processId + '.frames'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(frames[0].metadata.kind).toBe('bridge-run-binding')
      expect(frames.at(-1).terminal.captureError).toBeNull()
      const names = (await readdir(spool)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
      expect(names).toHaveLength(1)
      const receipt = JSON.parse(await readFile(join(spool, names[0]!), 'utf8'))
      expect(receipt.processes[0]).toMatchObject({ captureId: processId, closedAt: expect.any(String) })
      expect(receipt.latestSnapshot.capture).toEqual(captures[1])
      await bridge.close()
      bridge = await start()
      for (const [index, capture] of captures.entries()) {
        expect((await get('runs/graph-turn-' + (index + 1))).nativeCapture).toEqual(capture)
        expect(digest(await readFile(capture.path))).toBe(capture.sha256)
      }
    } finally { await bridge.close() }
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await new Promise<void>(resolve => local.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 360_000)
