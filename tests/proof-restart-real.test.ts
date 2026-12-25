/**
 * Proof only, never on a branch: a real Bridge without a cgroup, a real Claude Code (CLAUDE_BIN) killed while its Bash
 * command writes a line a second, and the restart inside the same turn. The model is a scripted loopback server.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { startServer, type BridgeServer } from '../src/server.js'

// As in a box without /sys/fs/cgroup.
vi.mock('../src/executors/owned-cgroup.js', () => ({
  createOwnedCgroup: () => { throw Object.assign(new Error('this host has no cgroup'), { code: 'ENOENT' }) },
}))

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
  if (/stopped unexpectedly/.test(said)) {
    const answers = messages.filter((message) => message.role === 'assistant').map((message) => words(message.content))
    const asked = messages.filter((message) => message.role === 'user').map((message) => words(message.content)).join(' ').match(/MESSAGE-\w+/g)
    return [{ type: 'text', text: `[carrying on; I said: ${answers.find((answer) => answer.includes('HERON')) ?? 'nothing'}; you asked: ${asked?.join(', ')}]` },
      { type: 'tool_use', name: 'Bash', input: { command: 'touch after && echo RAN-AFTER', description: 'one command' } }]
  }
  if (/MESSAGE-WORK/.test(said)) return [{ type: 'tool_use', name: 'Bash', input: { timeout: 600_000, description: 'writes a line a second',
    command: 'echo $$ > command.pid; while :; do echo tick >> lines; sleep 1; done' } }]
  return [{ type: 'text', text: 'the word is HERON' }]
}

let root: string, bridge: BridgeServer, model: Server

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'proof-restart-')))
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
  // Each start writes down its process id, whether it reopens the session, and whether the first one's command still lives.
  await writeFile(bin, `#!/bin/bash
case "$*" in *--version*) exec ${claude} "$@";; esac
[[ "$*" == *--resume* ]] && how=resumed || how=new
command=none
if [ -e "$PWD/command.pid" ]; then command=ended; case "$(cut -d' ' -f3 /proc/$(cat "$PWD/command.pid")/stat 2>/dev/null)" in ''|Z) ;; *) command=running;; esac; fi
echo "$$ $how $command $(date +%s%3N)" >> "$PWD/starts.log"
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
const until = async (what: string, met: () => boolean | Promise<boolean>, ms = 60_000) => {
  const deadline = Date.now() + ms
  while (!await met()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

it('real Claude Code killed beside its running command goes on in the same turn only after the command is gone', async () => {
  const cwd = await mkdtemp(join(root, 'work-'))
  const created = await call('/v1/sessions', { id: 'proof', model: 'claude-code/anthropic/sonnet', cwd })
  expect(created.status, await created.clone().text()).toBeLessThan(300)
  const post = async (name: string, message: string) => {
    const started = await call('/v1/sessions/proof/turns', { message, run_id: name, execution_id: name })
    expect(started.status, await started.clone().text()).toBe(202)
  }
  const end = async (name: string) => {
    await until(`the end of ${name}`, async () => (await (await call(`/v1/runs/${name}`)).json() as Block).terminal === true)
    const status = (await (await call(`/v1/runs/${name}`)).json() as Block).status
    const text = (await (await call(`/v1/runs/${name}/events`)).text()).split('\n').filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)) as Block).map((event) => event.event ?? event)
      .filter((event) => event.type === 'warning' || (event.type === 'message.part.updated' && event.part?.type === 'text'))
      .map((event) => event.type === 'warning' ? `<${event.code}>` : event.part.text).join(' ')
    console.log(`PROOF ${name}: ${status}: ${text}`)
    return { status, text }
  }
  const starts = () => readFileSync(join(cwd, 'starts.log'), 'utf8').trim().split('\n').map((line) => line.split(' '))
  const lines = () => readFileSync(join(cwd, 'lines'), 'utf8').split('\n').length - 1

  await post('first', 'MESSAGE-FIRST')
  expect(await end('first')).toEqual({ status: 'done', text: 'the word is HERON' })
  await post('work', 'MESSAGE-WORK')
  await until('the command to write', () => existsSync(join(cwd, 'lines')) && lines() >= 2)
  const killedAt = Date.now()
  process.kill(Number(starts()[0]![0]), 'SIGKILL')
  const work = await end('work')
  const after = lines()
  await new Promise((resolve) => setTimeout(resolve, 3_000))
  console.log(`PROOF starts: ${starts().map(([, how, command, at]) => `${how}, the command ${command}, ${Number(at) - killedAt} ms after the kill`).join(' | ')}`)
  console.log(`PROOF lines after the turn: ${after}, 3 s later: ${lines()}`)
  expect(starts().map(([, how, command]) => `${how} ${command}`)).toEqual(['new none', 'resumed ended'])
  expect(lines()).toBe(after)
  expect(work.status).toBe('done')
  expect(work.text).toContain('<runner_restarted>')
  expect(work.text).toContain('I said: the word is HERON; you asked: MESSAGE-FIRST, MESSAGE-WORK')
  // A command in the reopened session is answered by the operator's policy as before.
  expect(work.text).toContain('[command ran]')
  expect(existsSync(join(cwd, 'after'))).toBe(true)
}, 120_000)
