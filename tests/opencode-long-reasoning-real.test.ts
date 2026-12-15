/**
 * A retained OpenCode turn that reasons at length keeps the Bridge answering while it streams.
 *
 * Each reasoning delta becomes a canonical event that carries the part's whole text, so its cost grows with the
 * part. On Tangle Sandbox, Braid's coding agent on `fireworks/glm-5p3-flash` reasoned 145,738 characters in one part
 * (2026-12-15, trial ontology-kg-querying). The Bridge fell to about 33 ms an event against OpenCode's 10 to 25 ms,
 * ended at least 50 s behind, and drained its backlog without giving I/O a turn: Braid got no event for 45 s, every
 * status read missed its 15 s deadline for 61 s, and the run was recorded as unknown.
 *
 * Here the scripted model streams one long reasoning part. Its server and the client run on a worker thread, so they
 * keep their own pace however busy the Bridge's thread is. Status reads must answer within a few seconds, and the run's
 * event stream must stay within a few seconds of the model.
 *
 * Real Bridge, real OpenCode. Skipped when the binary is absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured
 * against opencode 1.19.6.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Session } from 'node:inspector/promises'
import { basename } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'
import { pluginPackageReady } from '../src/backends/opencode-plugin-deps.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
const PROVIDER = 'longpart'
const KEY = 'key-longpart'
/** The reasoning part: 200,000 characters in 30-character deltas, 150 a second (OpenCode's pace in the trial). */
const STREAM = { total: 200_000, piece: 30, perTick: 3, tickMs: 20 }
/** How long a status read or the event stream may trail. Each was over 15 s in the trial. */
const ANSWER_MS = 3_000
const LAG_MS = 5_000

/** The scripted model and the client, on their own thread. */
const WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { createServer } = require('node:http')
const { total, piece, perTick, tickMs } = workerData
const sent = []
const frame = (value) => 'data: ' + JSON.stringify(value) + '\n\n'
const chunk = (delta, finish = null, usage) => frame({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm',
  choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })
const words = ['tide', 'chart', 'harbor', 'current', 'ebb', 'flood', 'slack', 'moon', 'pier', 'buoy', 'shoal']
const text = (i) => { let s = ''; for (let w = i; s.length < piece; w += 1) s += words[w % words.length] + ' '; return s.slice(0, piece) }
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (data) => { body += data })
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (!body.includes('LONG-REASONING')) {
      res.end(chunk({ role: 'assistant', content: 'OK' }) + chunk({}, 'stop', { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 }) + 'data: [DONE]\n\n')
      return
    }
    let length = 0
    let index = 0
    const send = (delta) => { res.write(chunk(delta)); length += delta.reasoning_content.length; sent.push([Date.now(), length]) }
    send({ role: 'assistant', reasoning_content: text(index++) })
    const timer = setInterval(() => {
      for (let k = 0; k < perTick && length < total; k += 1) send({ reasoning_content: text(index++) })
      if (length < total) return
      clearInterval(timer)
      const tokens = Math.round(total / 4)
      res.end(chunk({ content: 'Charted.' }) + chunk({}, 'stop', { prompt_tokens: 30, completion_tokens: tokens + 2, total_tokens: tokens + 32,
        completion_tokens_details: { reasoning_tokens: tokens } }) + 'data: [DONE]\n\n')
    }, tickMs)
  })
})
/** When the model had sent this many characters of reasoning. */
const sentAt = (length) => {
  let low = 0
  let high = sent.length - 1
  if (high < 0 || sent[high][1] < length) return undefined
  while (low < high) { const mid = (low + high) >> 1; if (sent[mid][1] >= length) high = mid; else low = mid + 1 }
  return sent[low][0]
}
async function probe({ bridge, key, runId }) {
  const headers = { authorization: 'Bearer ' + key }
  const status = { reads: 0, maxMs: 0, over: 0 }
  const stream = { events: 0, reasoningEvents: 0, maxLagMs: 0, lastLength: 0, terminal: null }
  let done = false
  const reads = (async () => {
    while (!done) {
      const start = Date.now()
      try {
        const response = await fetch(bridge + '/v1/runs/' + runId, { headers, signal: AbortSignal.timeout(60000) })
        await response.text()
      } catch {}
      const ms = Date.now() - start
      status.reads += 1
      status.maxMs = Math.max(status.maxMs, ms)
      if (ms > 1000) status.over += 1
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  })()
  try {
    const response = await fetch(bridge + '/v1/runs/' + runId + '/events', { headers })
    const decoder = new TextDecoder()
    let buffer = ''
    let start = 0
    for await (const bytes of response.body) {
      buffer += decoder.decode(bytes, { stream: true })
      let boundary
      while ((boundary = buffer.indexOf('\n\n', start)) >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        start = 0
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        let envelope
        try { envelope = JSON.parse(data) } catch { continue }
        const event = envelope.event
        stream.events += 1
        if (event && event.type === 'message.part.updated' && event.part && event.part.type === 'reasoning') {
          stream.reasoningEvents += 1
          stream.lastLength = event.part.text.length
          const at = sentAt(stream.lastLength)
          if (at !== undefined) stream.maxLagMs = Math.max(stream.maxLagMs, Date.now() - at)
        }
        if (event && event.type === 'status' && (event.status === 'completed' || event.status === 'failed')) stream.terminal = event.status
      }
      if (stream.terminal) break
      start = Math.max(0, buffer.length - 1)
    }
  } finally {
    done = true
    await reads
  }
  parentPort.postMessage({ type: 'report', status, stream, sent: sent.length, streamedMs: sent.length ? sent[sent.length - 1][0] - sent[0][0] : 0 })
}
parentPort.on('message', (message) => { if (message.type === 'probe') probe(message).catch((error) => parentPort.postMessage({ type: 'error', message: String(error && error.stack || error) })) })
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ type: 'listening', port: server.address().port }))
`

interface Report {
  status: { reads: number; maxMs: number; over: number }
  stream: { events: number; reasoningEvents: number; maxLagMs: number; lastLength: number; terminal: string | null }
  sent: number
  streamedMs: number
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!ENABLED)('a retained opencode turn with a long reasoning part', () => {
  let worker: Worker
  let bridge: Awaited<ReturnType<typeof startServer>>
  const scratch = mkdtempSync(join(tmpdir(), 'oclp-'))
  const saved = { ...process.env }
  let cwd: string

  const call = async (path: string, body?: unknown): Promise<Response> => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120_000),
  })
  const next = (type: string): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const onMessage = (message: Record<string, unknown>): void => {
      if (message.type === 'error') { worker.off('message', onMessage); reject(new Error(String(message.message))); return }
      if (message.type !== type) return
      worker.off('message', onMessage)
      resolve(message)
    }
    worker.on('message', onMessage)
  })

  beforeAll(async () => {
    worker = new Worker(WORKER, { eval: true, workerData: STREAM })
    const { port } = await next('listening') as { port: number }
    process.env.XDG_CONFIG_HOME = join(scratch, 'config')
    process.env.XDG_DATA_HOME = join(scratch, 'data')
    process.env.XDG_CACHE_HOME = join(scratch, 'cache')
    process.env.XDG_STATE_HOME = join(scratch, 'state')
    process.env.HOME = join(scratch, 'home')
    process.env.TMPDIR = join(scratch, 't')
    mkdirSync(process.env.HOME, { recursive: true })
    mkdirSync(process.env.TMPDIR, { recursive: true })
    delete process.env.OPENCODE_STANDBY
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [PROVIDER]: { npm: '@ai-sdk/openai-compatible', name: PROVIDER, options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: KEY },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    cwd = mkdtempSync(join(scratch, 'work-'))
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: KEY, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(scratch, 'bridge'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const models = await call('/v1/models')
    expect(models.ok, await models.text()).toBe(true)
    const global = join(scratch, 'config', 'opencode')
    const ready = Date.now() + 60_000
    while (!pluginPackageReady(global) && Date.now() < ready) await pause(250)
    expect(pluginPackageReady(global)).toBe(true)
  }, 120_000)

  afterAll(async () => {
    await bridge?.close()
    await worker?.terminate()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    rmSync(scratch, { recursive: true, force: true })
  })

  it('answers status reads and keeps its event stream near the model while the part streams', async () => {
    const id = 'long-part'
    const runId = `${id}-run`
    const created = await call('/v1/sessions', { id, model: `opencode/${PROVIDER}/m`, cwd,
      interaction_policy: 'interactive', metadata: { retainedIdempotencyKey: `environment-braid-${id}` } })
    expect(created.status, await created.text()).toBe(201)
    const posted = await call(`/v1/sessions/${id}/turns`, { run_id: runId, execution_id: runId, turn_id: `${runId}-turn`,
      message: 'Plan the harbor survey. LONG-REASONING', interactions: { permission: true } })
    expect(posted.ok, await posted.text()).toBe(true)
    const session = new Session()
    session.connect()
    await session.post('Profiler.enable')
    await session.post('Profiler.setSamplingInterval', { interval: 500 })
    await session.post('Profiler.start')
    const report = next('report') as Promise<unknown> as Promise<Report>
    worker.postMessage({ type: 'probe', bridge: bridge.url, key: KEY, runId })
    const result = await report
    await call(`/v1/sessions/${id}/close`, {})
    console.info(`[long-reasoning] ${JSON.stringify(result)}`)
    type Node = { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }
    const { profile } = await session.post('Profiler.stop') as unknown as { profile: { nodes: Node[]; samples: number[]; timeDeltas: number[] } }
    const byId = new Map(profile.nodes.map((node) => [node.id, node]))
    const parent = new Map<number, number>()
    for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
    const key = (node: Node): string => `${node.callFrame.functionName || '(anon)'} ${basename(node.callFrame.url || '?')}:${node.callFrame.lineNumber + 1}`
    const self = new Map<string, number>()
    const total = new Map<string, number>()
    let all = 0
    profile.samples.forEach((id, index) => {
      const ms = (profile.timeDeltas[index + 1] ?? 0) / 1000
      const node = byId.get(id)!
      if (['(idle)', '(program)', '(garbage collector)'].includes(node.callFrame.functionName)) {
        self.set(node.callFrame.functionName, (self.get(node.callFrame.functionName) ?? 0) + ms)
        all += ms
        return
      }
      all += ms
      self.set(key(node), (self.get(key(node)) ?? 0) + ms)
      const seen = new Set<string>()
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
        const k = key(byId.get(at)!)
        if (seen.has(k)) continue
        seen.add(k)
        total.set(k, (total.get(k) ?? 0) + ms)
      }
    })
    const top = (map: Map<string, number>, n: number): string => [...map].sort((a, b) => b[1] - a[1]).slice(0, n)
      .map(([name, ms]) => `  ${ms.toFixed(0).padStart(7)} ms ${(100 * ms / all).toFixed(1).padStart(5)}%  ${name}`).join('\n')
    console.info(`[long-reasoning-profile] sampled ${all.toFixed(0)} ms\nSELF\n${top(self, 40)}\nTOTAL\n${top(total, 60)}`)
    session.disconnect()
    expect(result.stream.terminal).toBe('completed')
    // OpenCode may trim the finished part's trailing space.
    expect(result.stream.lastLength).toBeGreaterThanOrEqual(STREAM.total - STREAM.piece)
    expect(result.status.maxMs, 'the slowest status read, ms').toBeLessThan(ANSWER_MS)
    expect(result.stream.maxLagMs, 'how far the event stream trailed the model, ms').toBeLessThan(LAG_MS)
  }, 300_000)
})
