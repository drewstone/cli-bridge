/**
 * An OpenCode server started for the next stateless turn (opencode-standby.ts) costs no other turn anything, and a
 * turn on it recovers as a turn on `opencode run` does.
 *
 * 1. A waiting server held an executor slot for up to 300 s. Only an OpenCode stateless turn checked for that, so a
 *    retained session, or another backend's turn, waited its acquire deadline and was refused while the server sat
 *    idle. Now a waiting server holds no slot, and the turn that claims it takes one before its prompt goes out.
 * 2. A server that died mid-turn ended the turn with an error, where an `opencode run` killed mid-turn continues once
 *    in the same OpenCode session (runner-continuation.ts) when its scope proves the tree is gone. Now both end the
 *    same way: on a host with systemd scopes both continue; on one without, neither does.
 *
 * Real Bridge, real OpenCode, a local scripted model, so every time here is the runner's. Skipped when the binary is
 * absent, and by `CLI_BRIDGE_SKIP_REAL_OPENCODE=1`. Measured against opencode 1.19.6.
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, startServer } from '../src/server.js'
import { pluginPackageReady } from '../src/backends/opencode-plugin-deps.js'
import { scopedHostExecutorSnapshot } from '../src/executors/scoped-host.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const ENABLED = existsSync(BIN) && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'

interface ModelCall { at: number; body: string }

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function sse(text: string): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, number>) => `data: ${JSON.stringify({
    id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
  })}\n\n`
  return `${chunk({ role: 'assistant', content: text })}${chunk({}, 'stop', { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 })}data: [DONE]\n\n`
}

/**
 * The process at the client end of a loopback connection to this host's `serverPort` from `clientPort`: the one whose
 * open sockets include that connection's inode. Read from /proc by socket, never by command line.
 */
function connectionOwner(clientPort: number, serverPort: number): number | undefined {
  const hex = (port: number): string => port.toString(16).toUpperCase().padStart(4, '0')
  const inodes = new Set<string>()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try { text = readFileSync(table, 'utf8') } catch { continue }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/u)
      if (fields.length > 9 && fields[1]!.endsWith(`:${hex(clientPort)}`) && fields[2]!.endsWith(`:${hex(serverPort)}`)) inodes.add(fields[9]!)
    }
  }
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/u.test(name) && Number(name) !== process.pid)) {
    let fds: string[] = []
    try { fds = readdirSync(`/proc/${pid}/fd`) } catch { continue }
    for (const fd of fds) {
      try {
        const socket = /^socket:\[(\d+)\]$/u.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))
        if (socket && inodes.has(socket[1]!)) return Number(pid)
      } catch {}
    }
  }
  return undefined
}

describe.skipIf(!ENABLED)('an opencode server started for the next stateless turn', () => {
  let server: Server
  let modelPort = 0
  let baseURL: string
  const calls: ModelCall[] = []
  /** Model connections held open, closed when the test ends. */
  const held = new Set<{ end(): void }>()
  /** The runner each KILL- prompt came from, once it is killed; each marker is acted on once. */
  const killed = new Map<string, number | undefined>()
  const scratch = mkdtempSync(join(tmpdir(), 'ocsf-'))
  const saved = { ...process.env }

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (data: Buffer) => { body += data.toString('utf8') })
      req.on('end', () => {
        calls.push({ at: Date.now(), body })
        if (body.includes('HANG-HERE')) {
          // Never answered: the turn holds its runner, and so its executor slot, until it is cancelled.
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(': waiting\n\n')
          held.add(res)
          return
        }
        const marker = ['KILL-RUN', 'KILL-HERE'].find((name) => body.includes(name) && !killed.has(name))
        if (marker !== undefined) {
          // The runner dies mid-turn, as when the kernel stops it for memory, while its model call is open.
          const owner = connectionOwner(req.socket.remotePort!, modelPort)
          killed.set(marker, owner)
          if (owner !== undefined) process.kill(owner, 'SIGKILL')
          res.destroy()
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(sse(body.includes('CLI Bridge resumed your session') ? 'Resumed.' : 'OK'))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    modelPort = (server.address() as AddressInfo).port
    baseURL = `http://127.0.0.1:${modelPort}/v1`
    process.env.XDG_CONFIG_HOME = join(scratch, 'config')
    process.env.XDG_DATA_HOME = join(scratch, 'data')
    process.env.XDG_CACHE_HOME = join(scratch, 'cache')
    process.env.XDG_STATE_HOME = join(scratch, 'state')
    process.env.HOME = join(scratch, 'home')
    process.env.TMPDIR = join(scratch, 't')
    mkdirSync(process.env.HOME, { recursive: true })
    mkdirSync(process.env.TMPDIR, { recursive: true })
    delete process.env.OPENCODE_STANDBY
  })

  afterAll(async () => {
    for (const res of held) res.end()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  })

  /** A Bridge on this file's scripted provider, with `slots` executor slots and a 5 s wait for one. */
  async function bridgeWith(provider: string, key: string, slots: number) {
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { title: { disable: true } },
      provider: { [provider]: { npm: '@ai-sdk/openai-compatible', name: provider, options: { baseURL, apiKey: key },
        models: { m: { name: 'm', tool_call: true } } } },
    })
    const cwd = mkdtempSync(join(scratch, 'work-'))
    const bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: key, BRIDGE_TRACE: 'off', BRIDGE_DATA_DIR: join(scratch, `bridge-${provider}`),
        BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: BIN,
        // The same bound on both executors: the scoped one where systemd-run works, the host one where it does not.
        BRIDGE_HOST_MAX_CONCURRENCY: String(slots), BRIDGE_HOST_ACQUIRE_DEADLINE_MS: '5000',
        CLI_BRIDGE_SCOPE_MAX_CONCURRENCY: String(slots), CLI_BRIDGE_SCOPE_RESERVED_CONCURRENCY: '0', CLI_BRIDGE_SCOPE_ACQUIRE_DEADLINE_MS: '5000' }), port: 0 },
      cwd, quiet: true, handleSignals: false,
    })
    const call = async (path: string, body?: unknown, timeoutMs = 60_000): Promise<Response> => await fetch(`${bridge.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    // Setup lists the models first; that probe reads OpenCode's version and installs its plugin package.
    const models = await call('/v1/models')
    expect(models.ok, await models.text()).toBe(true)
    const global = join(scratch, 'config', 'opencode')
    const deadline = Date.now() + 60_000
    while (!pluginPackageReady(global) && Date.now() < deadline) await pause(250)
    expect(pluginPackageReady(global)).toBe(true)
    const profile = { name: 'standby faults', harness: 'opencode', model: { default: `${provider}/m`, provider } }
    /** One stateless turn, as Braid's setup sends: its status, answer, and how long its prompt took to reach the model. */
    const turn = async (content: string, override: Record<string, unknown> = {}): Promise<{ status: number; text: string; reachMs: number }> => {
      const before = calls.length
      const sent = Date.now()
      const response = await call('/v1/chat/completions', { model: `opencode/${provider}/m`, cwd, messages: [{ role: 'user', content }],
        agent_profile: { ...profile, ...override } })
      const text = await response.text()
      const reached = calls[before]
      return { status: response.status, text, reachMs: reached ? reached.at - sent : Number.POSITIVE_INFINITY }
    }
    const runEnd = async (runId: string): Promise<{ status: string; body: string }> => {
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const response = await call(`/v1/runs/${runId}`)
        const body = await response.text()
        const run = JSON.parse(body) as { terminal?: boolean; status?: string }
        if (run.terminal) return { status: run.status ?? 'unknown', body }
        await pause(50)
      }
      return { status: 'still running after 60 s', body: '' }
    }
    const createSession = async (id: string): Promise<void> => {
      const created = await call('/v1/sessions', { id, model: `opencode/${provider}/m`, cwd, agent_profile: profile })
      expect(created.status, await created.text()).toBe(201)
    }
    const postTurn = async (id: string, runId: string, message: string): Promise<void> => {
      const posted = await call(`/v1/sessions/${id}/turns`, { run_id: runId, message })
      expect(posted.ok, await posted.text()).toBe(true)
    }
    return { bridge, call, turn, runEnd, createSession, postTurn }
  }

  const leftovers = (): string[] => readdirSync(process.env.TMPDIR!).filter((name) => /^\.cli-bridge-(opencode-profile|ocs)-/u.test(name))

  it('holds no executor slot while it waits, and its turn takes one back', async () => {
    // Two slots: the first turn's own runner holds one while the next turn's server starts in the other.
    const { bridge, call, turn, runEnd, createSession, postTurn } = await bridgeWith('slots', 'key-slots', 2)
    try {
      const first = await turn('Reply with exactly OK.')
      expect(first.status, first.text).toBe(200)
      // The server for the next turn of this launch starts and waits.
      await pause(Math.max(4_000, first.reachMs * 2))

      // A retained session's turn that has not finished holds one slot.
      await createSession('busy')
      const hanging = calls.length
      await postTurn('busy', 'busy-1', 'HANG-HERE')
      const arrive = Date.now() + 30_000
      while (!calls.slice(hanging).some((entry) => entry.body.includes('HANG-HERE')) && Date.now() < arrive) await pause(20)
      expect(calls.slice(hanging).some((entry) => entry.body.includes('HANG-HERE')), 'the busy session never reached the model').toBe(true)

      // Another session starts its own runner in the second slot. The waiting server held that slot: this turn
      // waited 5 s and was refused.
      await createSession('other')
      const started = Date.now()
      await postTurn('other', 'other-1', 'Reply with exactly OK.')
      const other = await runEnd('other-1')
      expect(other.status, `a new session's turn, beside an idle standby server and one busy turn, after ${Date.now() - started} ms: ${other.body}`).toBe('done')

      // Both slots are free again; the next stateless turn of the launch runs on the server that waited, which takes a
      // slot back before its prompt goes out.
      const cancel = await call('/v1/runs/busy-1/cancel?wait_ms=15000', {})
      expect(cancel.status, await cancel.text()).toBe(200)
      for (const id of ['busy', 'other']) await call(`/v1/sessions/${id}/close`, {})
      const next = await turn('Reply with exactly OK.')
      expect(next.status, next.text).toBe(200)
      expect(JSON.parse(next.text).choices[0].message.content).toBe('OK')
      expect(next.reachMs, `the next turn reached the model after ${next.reachMs} ms; the first turn, which started OpenCode, after ${first.reachMs} ms`)
        .toBeLessThan(first.reachMs / 2)
    } finally {
      for (const id of ['busy', 'other']) await call(`/v1/sessions/${id}/close`, {}).catch(() => {})
      await bridge.close()
    }
    const gone = Date.now() + 20_000
    while (leftovers().length > 0 && Date.now() < gone) await pause(100)
    expect(leftovers()).toEqual([])
  }, 240_000)

  it('recovers a turn whose server died mid-turn as an interrupted opencode run recovers', async () => {
    const { bridge, turn } = await bridgeWith('death', 'key-death', 4)
    // A continuation needs proof that the dead runner's whole tree is gone, which only a systemd scope gives.
    const scopes = scopedHostExecutorSnapshot().memory_max !== null
    try {
      // Uncapped launches: a capped turn's continuation is refused for its unknown remaining budget, on either runner.
      const first = await turn('Reply with exactly OK.')
      expect(first.status, first.text).toBe(200)
      // A turn of another launch runs on its own `opencode run`; its runner is killed while its model call is open.
      const run = await turn('KILL-RUN', { name: 'standby faults, another launch' })
      expect(killed.get('KILL-RUN'), 'the scripted model found the opencode run that asked it').toBeDefined()
      await pause(Math.max(4_000, first.reachMs * 2))

      const before = calls.length
      const interrupted = await turn('KILL-HERE')
      expect(killed.get('KILL-HERE'), 'the scripted model found the server that asked it').toBeDefined()
      expect(interrupted.reachMs, `the turn reached the model after ${interrupted.reachMs} ms, so it ran on the waiting server; a turn that started OpenCode, after ${first.reachMs} ms`)
        .toBeLessThan(first.reachMs / 2)
      const outcome = (result: { status: number; text: string }): string => result.status !== 200 ? `failed ${result.status}`
        : String((JSON.parse(result.text) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content).includes('Resumed.') ? 'continued' : 'answered'
      console.info(`[standby-faults] scopes=${scopes} opencode run: ${outcome(run)}; standby server: ${outcome(interrupted)}`)
      expect(outcome(interrupted), `the standby turn: ${interrupted.text}; the opencode run turn: ${run.text}`).toBe(outcome(run))
      if (scopes) {
        expect(outcome(interrupted), interrupted.text).toBe('continued')
        // The continuation resumed the same OpenCode session: the history it sent carries the interrupted prompt.
        const resumed = calls.slice(before + 1).find((entry) => entry.body.includes('CLI Bridge resumed your session'))
        expect(resumed?.body).toContain('KILL-HERE')
      }
    } finally {
      await bridge.close()
    }
  }, 240_000)
})
