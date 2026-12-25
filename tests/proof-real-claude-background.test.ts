/** Proof only, never on a branch: a real Bridge process, a real Claude Code (CLAUDE_BIN), a scripted loopback model. */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'proof-bearer'
const claude = process.env.CLAUDE_BIN!
const pause = async (ms: number) => await new Promise((resolve) => setTimeout(resolve, ms))

type Block = Record<string, any>
const words = (content: unknown): string => typeof content === 'string' ? content
  : (content as Block[] ?? []).map((block) => block.text ?? (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''))).join(' ')
const background = (seconds: number) => ({ type: 'tool_use', name: 'Bash',
  input: { command: `touch job-started; sleep ${seconds}; touch job-ended; echo BGDONE`, description: 'background job', run_in_background: true } })

/** The scripted model: what it says to the last thing the user, a tool or the finished job told it. */
function plan(body: Block): Block[] {
  const messages = body.messages as Block[]
  const said = messages.slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
    .filter((message) => message.role === 'user').map((message) => words(message.content)).join(' ')
  if (!(body.tools ?? []).some((tool: Block) => tool.name === 'Bash')) return [{ type: 'text', text: 'side' }]
  if (/WOKE-RAN/.test(said)) return [{ type: 'text', text: '[woken turn done]' }]
  if (/denied|No one can answer/i.test(said)) return [{ type: 'text', text: '[woken turn DENIED]' }]
  if (/task-notification/.test(said)) return [{ type: 'tool_use', name: 'Bash', input: { command: 'touch woke && echo WOKE-RAN', description: 'woken command' } }]
  if (/running in background with ID/.test(said)) return [{ type: 'text', text: '[job started]' }]
  if (/START-SHORT/.test(said)) return [background(8)]
  if (/START-RACE/.test(said)) return [background(5)]
  if (/START-FOREVER/.test(said)) return [background(600)]
  // Claude reads messages that wait together in one request, so the answer names every one it was given, in order.
  return [{ type: 'text', text: (said.match(/MESSAGE-\w+/g) ?? ['something else']).map((asked) => `[answer to ${asked}]`).join('') }]
}

describe('real Bridge, real Claude Code, background job', () => {
  let root: string, bridge: BridgeServer, model: Server
  let counter = 0
  const open: (() => Promise<unknown>)[] = []

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'proof-background-')))
    model = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => { raw += chunk })
      request.on('end', () => {
        if (!request.url?.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
          response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}')
          return
        }
        const body = JSON.parse(raw) as Block
        const blocks = plan(body)
        const id = `msg_${Math.random().toString(36).slice(2)}`
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
        const stop = blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn'
        const reply = () => {
          if (!body.stream) {
            response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, type: 'message', role: 'assistant', model: body.model,
              content: blocks.map((block) => block.type === 'tool_use' ? { id: `toolu_${id}`, ...block } : block), stop_reason: stop, stop_sequence: null, usage }))
            return
          }
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          const send = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
          send('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
          blocks.forEach((block, index) => {
            send('content_block_start', { index, content_block: block.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: `toolu_${id}_${index}`, name: block.name, input: {} } })
            send('content_block_delta', { index, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
            send('content_block_stop', { index })
          })
          send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } })
          send('message_stop', {})
          response.end()
        }
        // The answer to this message takes longer than the job has left, so the job ends inside that turn.
        if (blocks.some((block) => String(block.text).includes('MESSAGE-RACE'))) setTimeout(reply, 4_000)
        else reply()
      })
    })
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    const { port } = model.address() as { port: number }
    await mkdir(join(root, 'home'))
    const bin = join(root, 'claude')
    await writeFile(bin, `#!/bin/bash
case "$*" in *--version*) exec ${claude} "$@";; esac
echo "$$" >> "$PWD/starts.log"
export HOME=${join(root, 'home')} ANTHROPIC_BASE_URL=http://127.0.0.1:${port} ANTHROPIC_API_KEY=dummy-local-only
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
exec ${claude} "$@"
`, { mode: 0o700 })
    bridge = await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off', BRIDGE_DATA_DIR: join(root, 'state'),
        BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin, BRIDGE_INTERACTION_POLICY: 'unattended-allow' }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
  }, 60_000)
  afterEach(async () => { for (const close of open.splice(0)) await close() })
  afterAll(async () => {
    await bridge?.close()
    model?.close()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const until = async (what: string, met: () => boolean | Promise<boolean>, ms = 25_000) => {
    const deadline = Date.now() + ms
    while (!await met()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
      await pause(50)
    }
  }
  const session = async () => {
    const id = `proof-${++counter}`
    const cwd = await mkdtemp(join(root, 'work-'))
    const created = await call('/v1/sessions', { id, model: 'claude-code/anthropic/sonnet', cwd })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    open.push(async () => await call(`/v1/sessions/${id}/close`, {}))
    return { id, cwd, starts: () => readFileSync(join(cwd, 'starts.log'), 'utf8').trim().split('\n').length }
  }
  const begin = async ({ id }: { id: string }, message: string) => {
    const n = ++counter
    const t0 = Date.now()
    const started = await call(`/v1/sessions/${id}/turns`, { message, turn_id: `${id}-turn-${n}`, run_id: `${id}-run-${n}`, execution_id: `${id}-execution-${n}` })
    expect(started.status, await started.clone().text()).toBe(202)
    const run = (await started.json() as Block).run
    const ref = { runId: run.id, provider: run.provider, environmentId: run.environmentId, sessionId: id, executionId: run.executionId, requestDigest: run.requestDigest }
    const events: Block[] = []
    const stop = new AbortController()
    const note = (line: string) => console.log(`${id} ${((Date.now() - t0) / 1000).toFixed(2).padStart(6)} ${line}`)
    void (async () => {
      const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(run.id)}/events`, { headers: { authorization: `Bearer ${BEARER}` }, signal: stop.signal })
      let buffer = ''
      const decoder = new TextDecoder()
      for await (const chunk of response.body! as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
          if (!buffer.startsWith('data:')) continue
          let event: Block
          try { event = JSON.parse(buffer.slice(5, end)) } catch { continue }
          const inner = event.event ?? event
          events.push(inner)
          if (inner.type === 'tool-heartbeat') note(`waiting: ${inner.toolName} for ${inner.elapsedMs} ms`)
          else if (inner.type === 'message.part.updated' && inner.part?.type === 'text') note(`says ${inner.part.text}`)
          else if (inner.type === 'message.part.updated' && inner.part?.type === 'tool') note(`tool ${inner.part.tool} ${inner.part.state.status}: ${inner.part.state.input?.command}`)
          else if (inner.type === 'status') note(`status ${inner.status}`)
          else if (inner.type === 'warning') note(`warning ${inner.message}`)
        }
      }
    })().catch(() => {})
    const snapshot = async () => await (await call(`/v1/runs/${encodeURIComponent(run.id)}`)).json() as Block
    open.unshift(async () => {
      stop.abort()
      if (!(await snapshot()).terminal) await call(`/v1/runs/${encodeURIComponent(run.id)}/cancel?wait_ms=5000`, {})
    })
    // A part's text grows with each of its events, so the last one is the part.
    const text = () => [...new Map(events.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text')
      .map((event) => [event.part.id, String(event.part.text)])).values()].join('')
    const cancel = async () => { await call(`/v1/runs/${encodeURIComponent(run.id)}/cancel?wait_ms=5000`, {}) }
    return { events, snapshot, text, note, cancel, steer: async (message: string) => {
      note(`>>> message ${message}`)
      const response = await call(`/v1/sessions/${id}/steer`, { operationId: `${id}-steer-${++counter}`, run: ref, message })
      const answer = await response.json() as Block
      note(`<<< ${response.status} ${answer.status}`)
      return answer.status
    } }
  }
  const ended = async (run: Awaited<ReturnType<typeof begin>>) => {
    await until('the run to end', async () => (await run.snapshot()).terminal === true
      && run.events.some((event) => event.type === 'status' && ['completed', 'failed', 'cancelled'].includes(event.status)))
    return (await run.snapshot()).status
  }

  it('A: a message sent while the job runs is answered in the same session, and the woken turn runs its command', async () => {
    const on = await session()
    const run = await begin(on, 'START-SHORT')
    await until('the first answer', () => run.text().includes('[job started]'))
    expect(await run.steer('MESSAGE-ONE')).toBe('accepted')
    await until('the answer', () => run.text().includes('[answer to MESSAGE-ONE]'))
    expect(existsSync(join(on.cwd, 'job-started')) && !existsSync(join(on.cwd, 'job-ended'))).toBe(true)
    expect(run.events.some((event) => event.type === 'tool-heartbeat')).toBe(true)
    expect(await ended(run)).toBe('done')
    expect(run.text()).toBe('[job started][answer to MESSAGE-ONE][woken turn done]')
    expect(existsSync(join(on.cwd, 'woke'))).toBe(true)
    const next = await begin(on, 'MESSAGE-AFTER')
    expect(await ended(next)).toBe('done')
    expect(next.text()).toBe('[answer to MESSAGE-AFTER]')
    expect(on.starts()).toBe(1)
  }, 60_000)

  it('B: the job ends while Claude answers a message, and the woken turn still runs its command in the run', async () => {
    const on = await session()
    const run = await begin(on, 'START-RACE')
    await until('the first answer', () => run.text().includes('[job started]'))
    await pause(3_000)
    expect(await run.steer('MESSAGE-RACE')).toBe('accepted')
    expect(await ended(run)).toBe('done')
    await pause(3_000)
    run.note(`command ran: ${existsSync(join(on.cwd, 'woke'))}; starts: ${on.starts()}`)
    expect(existsSync(join(on.cwd, 'woke'))).toBe(true)
    expect(run.text()).toBe('[job started][answer to MESSAGE-RACE][woken turn done]')
    expect(on.starts()).toBe(1)
  }, 60_000)

  it('C: two messages during a job that does not end are answered in order, and the job and the run live on', async () => {
    const on = await session()
    const run = await begin(on, 'START-FOREVER')
    await until('the first answer', () => run.text().includes('[job started]'))
    expect(await run.steer('MESSAGE-ONE')).toBe('accepted')
    expect(await run.steer('MESSAGE-TWO')).toBe('accepted')
    await until('both answers', () => run.text().includes('MESSAGE-TWO'))
    await pause(17_000)
    run.note(`run ${(await run.snapshot()).status}; job ended: ${existsSync(join(on.cwd, 'job-ended'))}; starts: ${on.starts()}`)
    expect(run.text().indexOf('MESSAGE-ONE')).toBeLessThan(run.text().indexOf('MESSAGE-TWO'))
    expect((await run.snapshot()).status).toBe('running')
    expect(existsSync(join(on.cwd, 'job-ended'))).toBe(false)
    expect(run.events.filter((event) => event.type === 'tool-heartbeat').length).toBeGreaterThanOrEqual(2)
    expect(on.starts()).toBe(1)
    const cancelledAt = Date.now()
    await run.cancel()
    expect(await ended(run)).toBe('cancelled')
    run.note(`cancelled in ${Date.now() - cancelledAt} ms`)
  }, 60_000)
})
