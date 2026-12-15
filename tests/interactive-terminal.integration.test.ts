/** A retained terminal session through the Bridge's HTTP API: a real server, a real pseudo-terminal
 * and a real executable in it. The executable is a disposable terminal program that never calls a
 * model: it draws, reads keys, and writes its session record in Claude Code's own transcript format,
 * which the observer reads with the maintained session reader. */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { canonicalAgentProfileDigest, type RuntimeEventEnvelope, type TerminalOutputEvent } from '@tangle-network/agent-interface'
import {
  type AgentInteractiveSessionControlClaim,
  type AgentInteractiveSessionRef,
  agentInteractiveSessionControlClaimRequestDigest,
  agentInteractiveSessionPromptRequestDigest,
  agentInteractiveSessionRefMatchesStart,
  agentInteractiveSessionRunRef,
  agentInteractiveSessionStopRequestDigest,
} from '@tangle-network/agent-interface/environment-provider'
import { loadConfig } from '../src/config.js'
import { startServer, type BridgeServer } from '../src/server.js'

/** The terminal program. Lines typed into it become turns in its Claude Code transcript. */
const runner = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const args = process.argv.slice(2)
// Anything but a terminal start (a login or version probe) has nothing to draw.
if (!args.includes('--session-id')) process.exit(0)
const sessionId = args[args.indexOf('--session-id') + 1]
const opening = args.filter((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--session-id')[0]
const cwd = process.cwd()
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl')
fs.mkdirSync(path.dirname(file), { recursive: true })
const record = (type, message) => fs.appendFileSync(file, JSON.stringify({ type, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd, sessionId, message }) + '\n')
const say = (text) => process.stdout.write(text + '\r\n')
let turn = 0, held = null, leaving = false
const assistant = (id, content, stop) => record('assistant', { id, role: 'assistant', model: 'fixture-model', content, stop_reason: stop,
  usage: { input_tokens: 23, output_tokens: 13 } })
const finish = (id, tool, text) => {
  record('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: 'ran ' + text }] })
  assistant(id + '-b', [{ type: 'text', text: 'echo: ' + text }], 'end_turn')
  say('echo: ' + text)
}
const submit = (text) => {
  if (text === 'quit') process.exit(0)
  if (text === 'hold-input') {
    process.stdin.pause()
    // With stdin paused the resize listener alone doesn't keep Node alive.
    // Stay attached until the terminal is resized. Bound the wait if the client leaves.
    const abandoned = setTimeout(() => process.exit(2), 30_000)
    process.stdout.once('resize', () => {
      clearTimeout(abandoned)
      process.stdin.resume()
    })
    process.stdout.write('\x1b[6n')
    return say('input paused')
  }
  if (text.startsWith('draft-')) return say('submitted ' + text.slice(-9) + ' length ' + text.length)
  if (held) { const { id, tool, text: asked } = held; held = null; return finish(id, tool, asked + '=' + text) }
  if (text === 'query') return process.stdout.write('\x1b[6n')
  // What a runner under tmux writes: a question inside a passthrough string, its escape doubled.
  if (text === 'wrapped') return process.stdout.write('\x1bPtmux;\x1b\x1b[c\x1b\\after-wrapped\r\n')
  // A runner with work to finish before it goes: asked to stop, it takes eight seconds and leaves by itself.
  // Asked twice, it drops the work and leaves at once, as many terminal programs do.
  if (text === 'linger') process.on('SIGTERM', () => { if (leaving) process.exit(3); leaving = true; setTimeout(() => process.exit(0), 8000) })
  const id = 'msg_' + (turn += 1), tool = 'toolu_' + turn
  record('user', { role: 'user', content: text })
  assistant(id + '-a', [{ type: 'text', text: 'working on ' + text }, { type: 'tool_use', id: tool, name: 'Bash', input: { command: 'echo ' + text } }], 'tool_use')
  // "ask" stops at the tool call and draws nothing more: a dialog waiting for its answer.
  if (text === 'ask') { held = { id, tool, text }; return say('allow Bash? (y/n)') }
  setTimeout(() => finish(id, tool, text), 200)
}
process.stdout.write('\x1b[?2004h')
say('fixture ready ' + process.stdout.columns + 'x' + process.stdout.rows)
process.stdout.on('resize', () => say('size ' + process.stdout.columns + 'x' + process.stdout.rows))
process.stdin.setRawMode(true)
let line = ''
process.stdin.on('data', (chunk) => {
  // A paste or cursor report can span several kernel reads.
  const commands = (line + chunk.toString('utf8')).replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '')
    .replace(/\x1b\[(\d+);(\d+)R/g, (_, row, col) => { say('cpr ' + row + ';' + col); return '' }).split('\r')
  line = commands.pop()
  for (const command of commands) submit(command)
})
if (opening) submit(opening)
`

interface Stream<T> {
  items: T[]
  waitFor(predicate: (items: T[]) => boolean, label: string, timeoutMs?: number): Promise<void>
  close(): void
}

/** Read one server-sent event stream into memory, as a client that can be killed at any time. */
async function open<T>(url: string): Promise<Stream<T> & { status: number; body?: { error?: { code: string } } }> {
  const controller = new AbortController()
  const response = await fetch(url, { signal: controller.signal })
  const items: T[] = []
  if (response.status !== 200) return { items, status: response.status, body: await response.json() as never, waitFor: async () => {}, close: () => {} }
  const waiters = new Set<() => void>()
  void (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for await (const chunk of response.body!) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true })
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const message = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const data = message.split('\n').filter((part) => part.startsWith('data:')).map((part) => part.slice(5).trimStart()).join('\n')
          if (data) items.push(JSON.parse(data) as T)
        }
        for (const wake of [...waiters]) wake()
      }
    } catch { /* the client was killed */ }
    for (const wake of [...waiters]) wake()
  })()
  return {
    items,
    status: 200,
    close: () => controller.abort(),
    async waitFor(predicate, label, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs
      while (!predicate(items)) {
        const left = deadline - Date.now()
        if (left <= 0) throw new Error(`timed out waiting for ${label}; saw ${JSON.stringify(items).slice(-1_500)}`)
        await new Promise<void>((resolve) => {
          const wake = (): void => { waiters.delete(wake); clearTimeout(timer); resolve() }
          const timer = setTimeout(wake, Math.min(left, 250))
          waiters.add(wake)
        })
      }
    },
  }
}

const screen = (frames: TerminalOutputEvent[]): string => frames.flatMap((frame) => frame.type === 'output' ? [frame.data] : []).join('')
const statuses = (events: RuntimeEventEnvelope[]): string[] => events.flatMap(({ event }) =>
  event.type === 'status' ? [`${event.status}${event.detail ? `:${event.detail}` : ''}`] : [])

describe('a retained terminal session through the Bridge', () => {
  let root: string, bridge: BridgeServer, cwd: string
  const sessionId = `terminal-${randomBytes(4).toString('hex')}`
  let ref: AgentInteractiveSessionRef, control: AgentInteractiveSessionControlClaim
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR

  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${bridge.url}/v1/interactive${path}`, { method, signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() as { success: boolean; data?: any; error?: { code: string; message: string } } }
  }
  const startRequest = (id: string, harness: string, extra: Record<string, unknown> = {}) => {
    const profile = { harness, ...(extra.profile as object | undefined) }
    const input = { profile, requestedProfileDigest: canonicalAgentProfileDigest(profile as never), cwd, ...(extra.initialPrompt ? { initialPrompt: extra.initialPrompt as string } : {}) }
    return { run: agentInteractiveSessionRunRef({ provider: 'cli-bridge', environmentId: 'test-bridge', sessionId: id, executionId: `execution-${id}` }, input as never), ...input }
  }
  const attach = async (size?: { cols: number; rows: number }) => {
    const attached = await call('POST', `/${sessionId}/terminal/attach`, { ref, control, ...size })
    expect(attached.status, JSON.stringify(attached.body)).toBe(200)
    return attached.body.data as { status: string; ref: { connectionId: string; cols: number; rows: number; isRunning: boolean }; attachCount: number; cursors: { earliest: number; latest: number } }
  }
  const frames = (connectionId: string, since?: number) =>
    open<TerminalOutputEvent>(`${bridge.url}/v1/interactive/${sessionId}/terminal?connectionId=${connectionId}${since === undefined ? '' : `&since=${since}`}`)
  const type = async (connectionId: string, data: string) =>
    expect((await call('POST', `/${sessionId}/terminal/input`, { connectionId, control, data })).status).toBe(200)
  const prompt = async (text: string) => {
    const material = { operationId: `prompt-${randomUUID()}`, ref, control, prompt: text }
    return call('POST', `/${sessionId}/prompt`, { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) })
  }

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'interactive-terminal-')))
    cwd = join(root, 'work')
    await mkdir(cwd)
    await mkdir(join(root, 'bin'))
    const bin = join(root, 'bin', 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${runner}`, { mode: 0o700 })
    // The terminal inherits the Bridge's environment, as a user's own would; this is where its records go.
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude-home')
    const config = loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin,
      CODEX_BIN: join(root, 'bin', 'absent-codex'), BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' })
    bridge = await startServer({ config: { ...config, port: 0 }, cwd: root, quiet: true, handleSignals: false })
  })
  afterAll(async () => {
    await bridge?.close()
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    await rm(root, { recursive: true, force: true })
  })

  it('starts the runner once and hands control to a coordinator', async () => {
    const request = startRequest(sessionId, 'claude-code')
    const started = await call('POST', `/${sessionId}`, request)
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    expect(started.body.data.state).toBe('running')
    expect(started.body.data.streamUrl).toBe(`/v1/interactive/${sessionId}/terminal`)
    ref = started.body.data.ref
    expect(agentInteractiveSessionRefMatchesStart(request as never, ref)).toBe(true)
    expect(started.body.data.control.generation).toBe(1)

    const again = await call('POST', `/${sessionId}`, request)
    expect(again.body.data.ref.incarnationId).toBe(ref.incarnationId)
    expect((await call('POST', `/${sessionId}`, startRequest(sessionId, 'claude-code', { initialPrompt: 'another start' }))).body.error?.code).toBe('session_running')

    const material = { operationId: `claim-${randomUUID()}`, ref, holderId: 'test-coordinator', expectedGeneration: 1 }
    const claim = { ...material, requestDigest: agentInteractiveSessionControlClaimRequestDigest(material) }
    const claimed = await call('POST', `/${sessionId}/control`, claim)
    expect(claimed.body.data.status).toBe('accepted')
    control = claimed.body.data.control
    expect(control.generation).toBe(2)
    expect((await call('POST', `/${sessionId}/control`, claim)).body.data.status).toBe('replayed')
    // The claim it replaced can no longer write.
    const stale = await call('POST', `/${sessionId}/terminal/attach`, { ref, control: started.body.data.control })
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'stale_control'])
    expect((await call('POST', `/${sessionId}/control/validate`, { ref, control })).body.data).toEqual({ valid: true })
    expect((await call('GET', `/${sessionId}`)).body.data.status.state).toBe('running')
  })

  it('carries keys in, the screen out, and the transcript beside it', async () => {
    const attached = await attach({ cols: 100, rows: 30 })
    expect([attached.status, attached.ref.cols, attached.ref.rows, attached.ref.isRunning]).toEqual(['attached', 100, 30, true])
    const terminal = await frames(attached.ref.connectionId)
    const observer = await open<RuntimeEventEnvelope>(`${bridge.url}/v1/interactive/${sessionId}/events`)
    // The runner learns the attached size either way: a runner that had already drawn is resized, and one still
    // starting reads the new size with its first look at the terminal. A loaded host takes the second path.
    await terminal.waitFor((seen) => /fixture ready 120x36[^]*size 100x30|fixture ready 100x30/.test(screen(seen)), 'the first screen at the attached size')
    expect(terminal.items[0]).toEqual({ type: 'ready', cols: 100, rows: 30 })
    // Idle at its prompt with no turn yet: the runner waits for the user.
    await observer.waitFor((seen) => statuses(seen).includes('started:waiting-for-input'), 'the first waiting state')

    await type(attached.ref.connectionId, 'hello\r')
    await terminal.waitFor((seen) => screen(seen).includes('echo: hello'), 'the echoed turn')
    await observer.waitFor((seen) => statuses(seen).at(-1) === 'completed:waiting-for-input', 'the turn to settle')
    const events = observer.items.map((envelope) => envelope.event)
    expect(events).toContainEqual(expect.objectContaining({ type: 'raw', backend: 'claude-code', event: expect.objectContaining({ type: 'user-message', text: 'hello' }) }))
    const parts = events.flatMap((event) => event.type === 'message.part.updated' ? [event.part] : [])
    expect(parts.flatMap((part) => part.type === 'text' ? [part.text] : [])).toEqual(['working on hello', 'echo: hello'])
    const tool = parts.filter((part) => part.type === 'tool').at(-1)
    expect(tool).toMatchObject({ tool: 'Bash', callID: 'toolu_1', state: { status: 'completed', input: { command: 'echo hello' }, output: 'ran hello' } })
    const usage = events.flatMap((event) => event.type === 'raw' && (event.event as { type?: string }).type === 'usage' ? [event.event as { usage: { inputTokens: number; outputTokens: number }; usageMode: string }] : [])
    expect(usage.map((entry) => [entry.usage.inputTokens, entry.usage.outputTokens, entry.usageMode])).toEqual([[23, 13, 'delta'], [23, 13, 'delta']])
    expect(statuses(observer.items)).toContain('processing')
    // Every envelope is ordered and names its run.
    expect(observer.items.map((envelope) => envelope.sequence)).toEqual(observer.items.map((_, index) => index + 1))
    expect(new Set(observer.items.map((envelope) => envelope.runId))).toEqual(new Set([ref.run.runId]))
    expect(new Set(observer.items.map((envelope) => envelope.eventId)).size).toBe(observer.items.length)

    // A passthrough string reaches the attached terminal whole.
    await type(attached.ref.connectionId, 'wrapped\r')
    await terminal.waitFor((seen) => screen(seen).includes('after-wrapped'), 'the passthrough string')
    expect(screen(terminal.items)).toContain('\x1bPtmux;\x1b\x1b[c\x1b\\after-wrapped')

    const resized = await call('POST', `/${sessionId}/terminal/resize`, { connectionId: attached.ref.connectionId, control, cols: 90, rows: 20 })
    expect(resized.body.data).toEqual({ cols: 90, rows: 20 })
    await terminal.waitFor((seen) => screen(seen).includes('size 90x20') && seen.some((frame) => frame.type === 'resize' && frame.cols === 90), 'the resize')

    // Kill the client. The runner is not the client's.
    const lastSeen = Math.max(...terminal.items.flatMap((frame) => frame.type === 'output' ? [frame.seq] : []))
    terminal.close()
    observer.close()
    // An empty write types nothing; it only asks whether the killed client's connection is gone yet.
    await expect.poll(async () => (await call('POST', `/${sessionId}/terminal/input`, { connectionId: attached.ref.connectionId, control, data: '' })).body.error?.code,
      { timeout: 10_000 }).toBe('unknown_connection')
    expect((await call('GET', `/${sessionId}`)).body.data.status.state).toBe('running')

    // With nobody attached: a prompt still reaches it, and a terminal query is answered by the Bridge.
    expect((await prompt('while away')).body.data.status).toBe('accepted')
    expect((await prompt('query')).body.data.status).toBe('accepted')

    // Reattach with the cursor: exactly what was missed, nothing twice. The pause is the time a client
    // has to attach and answer the query itself before the Bridge does.
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    const back = await attach()
    expect(back.status).toBe('reattached')
    expect(back.cursors.latest).toBeGreaterThan(lastSeen)
    const resumed = await frames(back.ref.connectionId, lastSeen + 1)
    await resumed.waitFor((seen) => screen(seen).includes('echo: while away') && screen(seen).includes('cpr 1;1'), 'the output written while detached')
    expect(resumed.items.flatMap((frame) => frame.type === 'output' ? [frame.seq] : [])[0]).toBe(lastSeen + 1)
    expect(screen(resumed.items)).not.toContain('echo: hello')

    // Reattach as a fresh terminal: the whole retained screen, no stale query, and the runner redraws.
    const fresh = await attach()
    const replay = await frames(fresh.ref.connectionId)
    await replay.waitFor((seen) => screen(seen).includes('size 90x19') && screen(seen).split('size 90x20').length === 3, 'the redraw after replay')
    expect(screen(replay.items)).toMatch(/fixture ready (120x36|100x30)/)
    expect(screen(replay.items)).toContain('echo: while away')
    expect(screen(replay.items)).not.toContain('\x1b[6n')
    // A replay keeps a control string whole or leaves it out. Half of one swallows the screen after it.
    expect(screen(replay.items)).toContain('after-wrapped')
    expect(screen(replay.items)).not.toMatch(/\x1b[P_^X]/)
    expect((await attach()).attachCount).toBe(3)
    resumed.close()
    replay.close()

    // The observer replays from a cursor too.
    const later = await open<RuntimeEventEnvelope>(`${bridge.url}/v1/interactive/${sessionId}/events?since=3`)
    await later.waitFor((seen) => seen.some(({ event }) => event.type === 'message.part.updated' && event.part.type === 'text' && event.part.text === 'echo: while away'), 'the detached turn in the transcript')
    expect(later.items[0]?.sequence).toBe(3)
    later.close()
    expect((await open(`${bridge.url}/v1/interactive/${sessionId}/events?since=99999`)).body?.error?.code).toBe('cursor_evicted')
  }, 60_000)

  it('says when the runner waits for the user inside a turn, and when it stops', async () => {
    const attached = await attach()
    const terminal = await frames(attached.ref.connectionId, attached.cursors.latest + 1)
    const observer = await open<RuntimeEventEnvelope>(`${bridge.url}/v1/interactive/${sessionId}/events`)
    // The session is idle, so the replay is over once its last turn is in and nothing more arrives.
    await observer.waitFor((seen) => seen.some(({ event }) => event.type === 'message.part.updated' && event.part.type === 'text' && event.part.text === 'echo: while away'), 'the replayed transcript')
    await new Promise((resolve) => setTimeout(resolve, 500))
    const mark = observer.items.length
    await type(attached.ref.connectionId, 'ask\r')
    await terminal.waitFor((seen) => screen(seen).includes('allow Bash?'), 'the dialog')
    await observer.waitFor((seen) => statuses(seen.slice(mark)).includes('processing:waiting-for-input'), 'waiting inside the turn')
    await type(attached.ref.connectionId, 'y\r')
    await observer.waitFor((seen) => statuses(seen.slice(mark)).at(-1) === 'completed:waiting-for-input', 'the answered turn to settle')
    expect(statuses(observer.items.slice(mark))).toEqual(['processing', 'processing:waiting-for-input', 'processing', 'completed:waiting-for-input'])

    const material = { operationId: `stop-${randomUUID()}`, ref, control }
    const stop = { ...material, requestDigest: agentInteractiveSessionStopRequestDigest(material) }
    const stopped = await call('DELETE', `/${sessionId}`, stop)
    expect([stopped.body.data.status, stopped.body.data.effect]).toEqual(['accepted', 'stopped'])
    expect((await call('DELETE', `/${sessionId}`, stop)).body.data.status).toBe('replayed')
    const status = (await call('GET', `/${sessionId}`)).body.data.status
    expect([status.state, status.reason]).toEqual(['exited', 'stopped'])
    await terminal.waitFor((seen) => seen.at(-1)?.type === 'exit', 'the terminal to close')
    await observer.waitFor((seen) => statuses(seen).at(-1) === 'cancelled:stopped', 'the last event')
    const gone = await call('POST', `/${sessionId}/terminal/input`, { connectionId: attached.ref.connectionId, control, data: 'x' })
    expect([404, 409]).toContain(gone.status)
  }, 60_000)

  it('refuses what it cannot do, by name', async () => {
    expect((await call('GET', '/no-such-session')).body.error?.code).toBe('unknown_session')
    const id = `refused-${randomBytes(3).toString('hex')}`
    const withHooks = await call('POST', `/${id}`, startRequest(id, 'claude-code', { profile: { tools: { Bash: false } } }))
    expect([withHooks.status, withHooks.body.error?.code]).toEqual([400, 'unsupported_start'])
    expect(withHooks.body.error?.message).toContain('tools')
    const absent = await call('POST', `/${id}`, startRequest(id, 'codex'))
    expect([absent.status, absent.body.error?.code]).toEqual([503, 'runner_missing'])
    const forged = startRequest(id, 'claude-code')
    expect((await call('POST', `/${id}`, { ...forged, cwd: join(root, 'elsewhere') })).body.error?.code).toBe('invalid_start')
    const listing = (await call('GET', '')).body.data
    expect(listing.runners['claude-code']).toEqual({ installed: true })
    expect(listing.runners.codex).toEqual({ installed: false })
    expect(listing.interactiveAgent.reattach).toBe(true)
  })

  const openTerminal = async () => {
    const id = `write-${randomUUID()}`
    const started = await call('POST', `/${id}`, startRequest(id, 'claude-code'))
    const { ref, control } = started.body.data
    const attached = await call('POST', `/${id}/terminal/attach`, { ref, control })
    const { connectionId } = attached.body.data.ref
    const terminal = await open<TerminalOutputEvent>(`${bridge.url}/v1/interactive/${id}/terminal?connectionId=${connectionId}`)
    await terminal.waitFor((seen) => screen(seen).includes('fixture ready'), 'the terminal prompt')
    const stop = async (claim: AgentInteractiveSessionControlClaim) => {
      const material = { operationId: randomUUID(), ref, control: claim }
      await call('DELETE', `/${id}`, { ...material, requestDigest: agentInteractiveSessionStopRequestDigest(material) })
      await terminal.waitFor((seen) => seen.at(-1)?.type === 'exit', 'the session to end')
      terminal.close()
    }
    return { id, ref, control, terminal, connectionId, stop }
  }

  it('keeps prompt receipts across control churn, including after the control replay window rolls', async () => {
    const { id, ref, control, terminal, stop } = await openTerminal()
    const first = { operationId: randomUUID(), ref, control, prompt: 'one α' }
    const send = (material: typeof first) => call('POST', `/${id}/prompt`, {
      ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material),
    })
    const together = await Promise.all([send(first), send(first)])
    expect(together.map((r) => r.body.data.status).sort()).toEqual(['accepted', 'replayed'])
    const digest = agentInteractiveSessionPromptRequestDigest(first)
    const claim = (generation: number, operationId = randomUUID()) => {
      const material = { ref, operationId, holderId: 'operator', expectedGeneration: generation }
      return call('POST', `/${id}/control`, {
        ...material, requestDigest: agentInteractiveSessionControlClaimRequestDigest(material),
      })
    }
    // Roll the entire 1,024-operation window through legitimate control changes.
    let current = control
    for (let i = 0; i < 1_025; i++) {
      const next = await claim(current.generation)
      expect(next.body.data.status).toBe('accepted')
      current = next.body.data.control
    }
    // Reclaiming the terminal changes the signed command, even for identical text.
    expect((await send({ ...first, control: current })).body.data).toMatchObject({ status: 'conflict', existingRequestDigest: digest })
    expect((await send(first)).body.data.status).toBe('replayed')
    expect((await claim(current.generation, first.operationId)).body.data).toMatchObject({
      status: 'conflict', conflictReason: 'operation_reuse', existingRequestDigest: digest,
    })
    const next = { ...first, operationId: randomUUID(), control: current, prompt: 'two' }
    expect((await send(next)).body.data.status).toBe('accepted')
    await terminal.waitFor((seen) => screen(seen).includes('echo: two'), 'the next accepted prompt')
    await stop(current)
    expect(screen(terminal.items).match(/echo: one α/g)).toHaveLength(1)
  }, 90_000)

  it('keeps manual drafts out of a pending prompt while forwarding terminal responses', async () => {
    const { id, ref, control, terminal, connectionId, stop } = await openTerminal()
    const material = { operationId: randomUUID(), ref, control, prompt: 'hold-input\rdraft-' + 'x'.repeat(256 * 1024) }
    const pending = call('POST', `/${id}/prompt`, { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) })
    await terminal.waitFor((seen) => screen(seen).includes('input paused'), 'the paused reader')
    expect(screen(terminal.items)).toContain('\x1b[6n')
    const input = (data: string) => call('POST', `/${id}/terminal/input`, { connectionId, control, data })
    for (const data of ['t', '\x1b[200~draft\x1b[201~', '\x1b[11;8R\r', '\x1b[11;8Rdraft']) {
      expect((await input(data)).body.error?.code).toBe('prompt_in_progress')
    }
    expect((await input('\x1b[11;8R')).status).toBe(200)
    expect((await call('POST', `/${id}/terminal/resize`, { connectionId, control, cols: 97, rows: 29 })).status).toBe(200)
    expect((await pending).body.data.status).toBe('accepted')
    const expected = 'submitted xxxxxxxxx length ' + ('draft-'.length + 256 * 1024)
    await terminal.waitFor((seen) => screen(seen).includes(expected), 'only the automated prompt')
    expect(screen(terminal.items)).toContain('cpr 11;8')
    expect((await input('my draft\r')).status).toBe(200)
    await terminal.waitFor((seen) => screen(seen).includes('echo: my draft'), 'manual input restored')
    await stop(control)
  }, 30_000)

  it('cannot apply a late paste receipt to a queued follow-up or retype an unknown operation', async () => {
    const { id, ref, control, terminal, connectionId, stop } = await openTerminal()
    const submit = (prompt: string) => {
      const material = { operationId: randomUUID(), ref, control, prompt }
      const command = { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) }
      return () => call('POST', `/${id}/prompt`, command)
    }
    const paste = submit('hold-input\rdraft-' + 'x'.repeat(256 * 1024))
    const followup = submit('queued while reader is paused')
    const pending = paste()
    await terminal.waitFor((seen) => screen(seen).includes('input paused'), 'the paused reader')
    // Hold the real kernel write past the deadline. The second operation is already waiting for its turn.
    const results = await Promise.all([pending, paste(), followup()])
    for (const response of results) expect(response.body.data).toMatchObject({ status: 'unknown', retryable: true })
    expect((await call('POST', `/${id}/terminal/resize`, { connectionId, control, cols: 97, rows: 29 })).status).toBe(200)
    expect((await call('POST', `/${id}/terminal/input`, { connectionId, control, data: 'confirmed\r' })).status).toBe(200)
    await terminal.waitFor((seen) => screen(seen).includes('submitted confirmed'), 'manual input after the released paste')
    // Manual input follows every byte of the late write on this same stream.
    for (const response of [await paste(), await followup()]) expect(response.body.data.status).toBe('unknown')
    await stop(control)
    expect(screen(terminal.items).match(/submitted /g)).toHaveLength(1)
    expect(screen(terminal.items)).not.toContain('queued while reader is paused')
  }, 30_000)

  it('cannot submit a pending draft on behalf of a controller who lost the terminal', async () => {
    const { id, ref, control, terminal, connectionId, stop } = await openTerminal()
    // Fill the real kernel buffer, then move control before resuming the terminal's reads.
    const material = { operationId: randomUUID(), ref, control, prompt: 'hold-input\rdraft-' + 'x'.repeat(256 * 1024) }
    const command = { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) }
    const send = (payload = command) => call('POST', `/${id}/prompt`, payload)
    const pending = send()
    await terminal.waitFor((seen) => screen(seen).includes('input paused'), 'a paste that reached the terminal')
    const changed = { ...material, prompt: 'same operation with different text' }
    const conflict = () => send({ ...changed, requestDigest: agentInteractiveSessionPromptRequestDigest(changed) })
    expect((await conflict()).body.data).toMatchObject({ status: 'conflict', existingRequestDigest: command.requestDigest })
    const claim = { operationId: randomUUID(), ref, holderId: 'second', expectedGeneration: control.generation }
    const handoff = await call('POST', `/${id}/control`, { ...claim, requestDigest: agentInteractiveSessionControlClaimRequestDigest(claim) })
    const current = handoff.body.data.control
    expect((await call('POST', `/${id}/terminal/resize`, { connectionId, control: current, cols: 99, rows: 27 })).status).toBe(200)
    for (const response of [await pending, await send()]) {
      expect(response.body.data).toMatchObject({ status: 'unknown', retryable: true, requestDigest: command.requestDigest })
    }
    expect((await conflict()).body.data).toMatchObject({ status: 'conflict', existingRequestDigest: command.requestDigest })
    // Another scripted prompt must not press Enter on the draft. The new controller can finish it by hand.
    const next = { operationId: randomUUID(), ref, control: current, prompt: 'new prompt' }
    const blocked = await call('POST', `/${id}/prompt`, { ...next, requestDigest: agentInteractiveSessionPromptRequestDigest(next) })
    expect(blocked.body.error?.code).toBe('prompt_uncertain')
    expect((await call('POST', `/${id}/terminal/input`, { connectionId, control: current, data: 'confirmed\r' })).status).toBe(200)
    await terminal.waitFor((seen) => screen(seen).includes('submitted confirmed'), 'the new controller to submit the draft')
    expect(screen(terminal.items).match(/submitted /g)).toHaveLength(1)
    await stop(current)
  }, 30_000)

  it('reports one unconfirmed submission to both callers when the runner exits mid-paste', async () => {
    const { id, ref, control, terminal } = await openTerminal()
    // The first line exits the real process. More than a PTY buffer follows, so the helper
    // cannot confirm the entire paste even if the Bridge filled its own stdin pipe.
    const material = { operationId: randomUUID(), ref, control, prompt: 'quit\r' + 'z'.repeat(384 * 1024) }
    const command = { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) }
    const send = () => call('POST', `/${id}/prompt`, command)
    const pending = await Promise.all([send(), send()])
    await terminal.waitFor((seen) => seen.at(-1)?.type === 'exit', 'the runner exit before Enter')
    for (const response of [...pending, await send()]) {
      expect(response.body.data).toMatchObject({ status: 'unknown', retryable: true, requestDigest: command.requestDigest })
    }
    expect((await call('GET', `/${id}`)).body.data.status).toMatchObject({ state: 'exited', exitCode: 0 })
    terminal.close()
  }, 30_000)

  it('submits an opening prompt and reports a runner that leaves by itself', async () => {
    const id = `opening-${randomBytes(3).toString('hex')}`
    const started = await call('POST', `/${id}`, startRequest(id, 'claude-code', { initialPrompt: 'first words' }))
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const observer = await open<RuntimeEventEnvelope>(`${bridge.url}/v1/interactive/${id}/events`)
    await observer.waitFor((seen) => statuses(seen).at(-1) === 'completed:waiting-for-input', 'the opening turn to settle')
    expect(observer.items.map(({ event }) => event).filter((event) => event.type === 'raw' && (event.event as { type?: string }).type === 'user-message'))
      .toEqual([expect.objectContaining({ event: expect.objectContaining({ text: 'first words' }) })])
    const material = { operationId: `prompt-${randomUUID()}`, ref: started.body.data.ref, control: started.body.data.control, prompt: 'quit' }
    await call('POST', `/${id}/prompt`, { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) })
    await observer.waitFor((seen) => statuses(seen).at(-1) === 'completed:exited', 'the runner to leave')
    const status = (await call('GET', `/${id}`)).body.data.status
    expect([status.state, status.reason, status.exitCode]).toEqual(['exited', 'exited', 0])
  }, 30_000)

  it('lets a stopped runner finish leaving, and says so meanwhile', async () => {
    const id = `leaving-${randomBytes(3).toString('hex')}`
    const started = await call('POST', `/${id}`, startRequest(id, 'claude-code', { initialPrompt: 'linger' }))
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const observer = await open<RuntimeEventEnvelope>(`${bridge.url}/v1/interactive/${id}/events`)
    await observer.waitFor((seen) => statuses(seen).at(-1) === 'completed:waiting-for-input', 'the opening turn to settle')

    const material = { operationId: `stop-${randomUUID()}`, ref: started.body.data.ref, control: started.body.data.control }
    const stop = { ...material, requestDigest: agentInteractiveSessionStopRequestDigest(material) }
    const asked = await call('DELETE', `/${id}`, stop)
    // The request answers before the runner is done; the runner is still there and still has its time.
    expect([asked.body.data.status, asked.body.data.effect]).toEqual(['accepted', 'stop_requested'])
    expect((await call('GET', `/${id}`)).body.data.status.state).toBe('running')
    // A second request starts no second stop: a second SIGTERM would make this runner drop its work and exit 3.
    const again = { ...material, operationId: `stop-${randomUUID()}` }
    const second = call('DELETE', `/${id}`, { ...again, requestDigest: agentInteractiveSessionStopRequestDigest(again) })

    await observer.waitFor((seen) => statuses(seen).at(-1) === 'cancelled:stopped', 'the runner to leave', 20_000)
    expect(['stopped', 'stop_requested']).toContain((await second).body.data.effect)
    const status = (await call('GET', `/${id}`)).body.data.status
    // Exit code 0 is a runner that finished and left by itself. A killed one reports the signal instead.
    expect([status.state, status.reason, status.exitCode, status.exitSignal]).toEqual(['exited', 'stopped', 0, undefined])
    expect((await call('DELETE', `/${id}`, stop)).body.data).toMatchObject({ status: 'replayed', effect: 'stopped' })
    observer.close()
  }, 45_000)
})
