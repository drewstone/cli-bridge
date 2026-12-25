/** Proof only, never on a branch: a real Bridge, a real Claude Code (CLAUDE_BIN) hung in a command, a cancel, and the next turn. The model is a scripted loopback server. */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'proof-bearer'
const claude = process.env.CLAUDE_BIN!
type Block = Record<string, any>
const words = (content: unknown): string => typeof content === 'string' ? content
  : (content as Block[] ?? []).map((block) => block.text ?? (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''))).join(' ')

/** The scripted model knows only what Claude sends it, so what it repeats is what the session remembers. */
function plan(body: Block): Block[] {
  const messages = body.messages as Block[]
  const said = messages.slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
    .filter((message) => message.role === 'user').map((message) => words(message.content)).join(' ')
  if (!(body.tools ?? []).some((tool: Block) => tool.name === 'Bash')) return [{ type: 'text', text: 'side' }]
  if (/RAN-AFTER/.test(said)) return [{ type: 'text', text: '[command ran]' }]
  if (/MESSAGE-WHAT/.test(said)) {
    const answers = messages.filter((message) => message.role === 'assistant').map((message) => words(message.content))
    const asked = messages.filter((message) => message.role === 'user').map((message) => words(message.content)).join(' ').match(/MESSAGE-\w+/g)
    return [{ type: 'text', text: `[I said: ${answers.find((answer) => answer.includes('HERON')) ?? 'nothing'}; you asked: ${asked?.join(', ')}]` }]
  }
  if (/MESSAGE-COMMAND/.test(said)) return [{ type: 'tool_use', name: 'Bash', input: { command: 'touch after && echo RAN-AFTER', description: 'one command' } }]
  if (/MESSAGE-HANG/.test(said)) return [{ type: 'tool_use', name: 'Bash', input: { timeout: 600_000, description: 'hangs',
    command: `trap '' TERM INT; echo $$ > hang.pid; while :; do sleep 1; done` } }]
  return [{ type: 'text', text: 'the word is HERON' }]
}

let root: string, bridge: BridgeServer, model: Server

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'proof-cancel-')))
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
    })
  })
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
  const { port } = model.address() as { port: number }
  await mkdir(join(root, 'home'))
  const bin = join(root, 'claude')
  await writeFile(bin, `#!/bin/bash
case "$*" in *--version*) exec ${claude} "$@";; esac
[[ "$*" == *--resume* ]] && echo "$$ resumed" >> "$PWD/starts.log" || echo "$$ new" >> "$PWD/starts.log"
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
afterAll(async () => {
  await bridge?.close()
  model?.close()
  await rm(root, { recursive: true, force: true })
})

const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
  method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const until = async (what: string, met: () => boolean | Promise<boolean>, ms = 30_000) => {
  const deadline = Date.now() + ms
  while (!await met()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return false } }

it('real Claude Code hung in a command is cancelled, is gone with its command, and the next turn remembers the first answer', async () => {
  const cwd = await mkdtemp(join(root, 'work-'))
  const created = await call('/v1/sessions', { id: 'proof', model: 'claude-code/anthropic/sonnet', cwd })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
  const view = async () => await (await call('/v1/sessions/proof')).json() as Block
  const post = async (name: string, message: string) => {
    const started = await call('/v1/sessions/proof/turns', { message, run_id: name, execution_id: name })
    expect(started.status, await started.clone().text()).toBe(202)
  }
  const turn = async (name: string, message: string) => {
    await post(name, message)
    await until(`the end of ${name}`, async () => (await (await call(`/v1/runs/${name}`)).json() as Block).terminal === true)
    const status = (await (await call(`/v1/runs/${name}`)).json() as Block).status
    const text = (await (await call(`/v1/runs/${name}/events`)).text()).split('\n').filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)) as Block).map((event) => event.event ?? event)
      .filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text').map((event) => event.part.text).join('')
    console.log(`PROOF ${name}: ${status}: ${text}`)
    return { status, text }
  }
  const starts = () => readFileSync(join(cwd, 'starts.log'), 'utf8').trim().split('\n')

  expect(await turn('first', 'MESSAGE-FIRST')).toEqual({ status: 'done', text: 'the word is HERON' })
  await post('hung', 'MESSAGE-HANG')
  await until('the command that hangs', () => existsSync(join(cwd, 'hang.pid')) && readFileSync(join(cwd, 'hang.pid'), 'utf8').trim() !== '')
  const old = { claude: Number(starts()[0]!.split(' ')[0]), command: Number(readFileSync(join(cwd, 'hang.pid'), 'utf8')) }
  console.log(`PROOF before the cancel: Claude alive ${alive(old.claude)}, its command alive ${alive(old.command)}`)
  expect([alive(old.claude), alive(old.command)]).toEqual([true, true])

  const asked = Date.now()
  const cancelled = await (await call('/v1/runs/hung/cancel?wait_ms=20000', {})).json() as Block
  const after = { claude: alive(old.claude), command: alive(old.command) }
  console.log(`PROOF after the cancel, ${Date.now() - asked} ms: run ${cancelled.run.status}, Claude alive ${after.claude}, its command alive ${after.command}; session ${(await view()).status}`)
  expect(cancelled.run.status).toBe('cancelled')
  expect(after).toEqual({ claude: false, command: false })
  expect((await view()).status).toBe('idle')

  const next = await turn('next', 'MESSAGE-WHAT')
  expect(next.status).toBe('done')
  expect(next.text).toContain('I said: the word is HERON')
  expect(next.text).toContain('MESSAGE-HANG')
  // A command in the reopened session is answered by the operator's policy as before.
  expect(await turn('command', 'MESSAGE-COMMAND')).toEqual({ status: 'done', text: '[command ran]' })
  expect(existsSync(join(cwd, 'after'))).toBe(true)
  console.log(`PROOF processes of the session: ${starts().map((start) => start.split(' ')[1]).join(', ')}`)
  expect(starts().map((start) => start.split(' ')[1])).toEqual(['new', 'resumed'])
}, 120_000)
