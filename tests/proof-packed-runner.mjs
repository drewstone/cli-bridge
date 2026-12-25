/**
 * Proof only, never on a branch: the installed package (PACKED_DIR) with a real OpenCode (REAL_OPENCODE), on a host
 * where the Bridge can make no cgroup. The model is a scripted loopback server. No key and no login.
 *
 * 1. A turn with one tool call ends well, and closing its session leaves none of its processes.
 * 2. OpenCode is killed beside its running command. The Bridge does not start OpenCode again inside a turn: the turn
 *    must fail, the command must have ended before anything new starts, and the next message must be refused.
 */
import assert from 'node:assert/strict'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const opencode = realpathSync(process.env.REAL_OPENCODE)
const packed = join(process.env.PACKED_DIR, 'node_modules/@tangle-network/cli-bridge')
const version = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8')).version

// As in a box without /sys/fs/cgroup. The package itself is not touched.
const mkdir = fs.mkdirSync
fs.mkdirSync = (path, ...rest) => {
  if (String(path).startsWith('/sys/fs/cgroup')) throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
  return mkdir(path, ...rest)
}
syncBuiltinESMExports()

const root = realpathSync(mkdtempSync(join(tmpdir(), 'proof-packed-')))
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (what, met, ms = 60_000) => {
  const deadline = Date.now() + ms
  while (!await met()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await pause(20)
  }
}

const stat = (pid) => {
  try {
    const line = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const [state, parent] = line.slice(line.lastIndexOf(')') + 2).split(' ')
    return { state, parent: Number(parent) }
  } catch { return null }
}
const alive = (pid) => !['Z', 'X', undefined].includes(stat(pid)?.state)
const argv = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) } catch { return [] } }
/** The process and everything above it, up to this one. */
const chain = (pid) => {
  const found = []
  for (let at = pid; at > 1 && at !== process.pid; at = stat(at)?.parent ?? 0) found.push(at)
  return found
}
const short = (pid) => {
  const words = argv(pid)
  for (const name of ['runner-parent.mjs', 'opencode-serve-socket.mjs']) if (words[1]?.endsWith(name)) return name
  return words[0] === opencode ? `opencode ${words[1]}` : (words[0] ?? 'gone').split('/').at(-1)
}
/** Every process of the Bridge's runners, wherever it hangs. */
const runners = () => readdirSync('/proc').filter((name) => /^\d+$/u.test(name)).map(Number)
  .filter((pid) => alive(pid) && argv(pid).some((word) => word === opencode || word.endsWith('/runner-parent.mjs') || word.endsWith('/opencode-serve-socket.mjs')))

const work = join(root, 'work')
const commandPid = join(root, 'command.pid')
const lines = () => existsSync(join(root, 'lines')) ? readFileSync(join(root, 'lines'), 'utf8').split('\n').length - 1 : 0
const words = (content) => typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join(' ')

/** The scripted model knows only what OpenCode sends it, so what it repeats is what the session remembers. */
function plan({ messages, tools }) {
  if (!tools?.length) return { text: 'side' }
  const last = messages.at(-1)
  if (last.role === 'tool') return { text: words(last.content).includes('RAN-TOOL') ? 'the word is HERON' : `the tool said ${words(last.content).slice(0, 200)}` }
  const asked = messages.filter((message) => message.role === 'user').map((message) => words(message.content)).join(' ').match(/MESSAGE-\w+/gu) ?? []
  if (asked.at(-1) === 'MESSAGE-TOOL') return { command: `echo $$ > ${join(root, 'tool.pid')}; echo RAN-TOOL` }
  if (asked.at(-1) === 'MESSAGE-WORK') return { command: `echo $$ > ${commandPid}; while :; do echo tick >> ${join(root, 'lines')}; sleep 1; done` }
  const said = messages.filter((message) => message.role === 'assistant').map((message) => words(message.content)).filter(Boolean)
  return { text: `I said: ${said.join(', ') || 'nothing'}; you asked: ${asked.join(', ')}` }
}
const model = createServer((request, response) => {
  let raw = ''
  request.on('data', (chunk) => { raw += chunk })
  request.on('end', () => {
    const { text, command } = plan(JSON.parse(raw))
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm',
      choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(`${chunk(command
      ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: 'bash',
        arguments: JSON.stringify({ command, timeout: 600_000, description: 'one command' }) } }] }
      : { role: 'assistant', content: text })}${chunk({}, command ? 'tool_calls' : 'stop')}data: [DONE]\n\n`)
  })
})
await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve))

for (const name of ['home', 'config', 'data', 'cache', 'state', 'work']) mkdir(join(root, name))
Object.assign(process.env, {
  HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
  XDG_STATE_HOME: join(root, 'state'), OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'probe/m', agent: { title: { disable: true } }, provider: { probe: { npm: '@ai-sdk/openai-compatible',
    name: 'probe', options: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'loopback' }, models: { m: { name: 'm', tool_call: true } } } } }),
})
// Each start writes down its process id, what it is for, and whether the first command still lives.
const bin = join(root, 'opencode')
writeFileSync(bin, `#!/bin/bash
command=none
if [ -e ${commandPid} ]; then command=ended; case "$(cut -d' ' -f3 /proc/$(cat ${commandPid})/stat 2>/dev/null)" in ''|Z) ;; *) command=running;; esac; fi
echo "$$ $1 $command $(date +%s%3N)" >> ${join(root, 'starts')}
exec ${opencode} "$@"
`)
chmodSync(bin, 0o700)
const servers = () => (existsSync(join(root, 'starts')) ? readFileSync(join(root, 'starts'), 'utf8') : '').trim().split('\n').map((line) => line.split(' '))
  .filter(([, what]) => what === 'serve').map(([pid, , command, at]) => ({ pid: Number(pid), command, at: Number(at) }))

const { loadConfig, startServer } = await import(pathToFileURL(join(packed, 'index.mjs')).href)
const bearer = 'proof-bearer'
const bridge = await startServer({ config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: bearer, BRIDGE_TRACE: 'off',
  BRIDGE_DATA_DIR: join(root, 'bridge'), BRIDGE_BACKENDS: 'opencode', OPENCODE_BIN: bin }), port: 0 }, cwd: work, quiet: true, handleSignals: false })
const call = (path, body) => fetch(`${bridge.url}${path}`, { headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(90_000) })
const open = async (id) => {
  const created = await call('/v1/sessions', { id, model: 'opencode/probe/m', cwd: work, interaction_policy: 'unattended-allow' })
  assert.ok(created.ok, await created.text())
}
const post = (id, run, message) => call(`/v1/sessions/${id}/turns`, { message, run_id: run, execution_id: run })
const end = async (run) => {
  await until(`the end of ${run}`, async () => (await (await call(`/v1/runs/${run}`)).json()).terminal === true)
  const endedAt = Date.now()
  const { status } = await (await call(`/v1/runs/${run}`)).json()
  const events = (await (await call(`/v1/runs/${run}/events`)).text()).split('\n').filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6))).map((event) => event.event ?? event)
  const parts = events.filter((event) => event.type === 'message.part.updated').map((event) => event.part)
  const text = parts.filter((part) => part.type === 'text').map((part) => part.text).at(-1) ?? ''
  const tools = parts.filter((part) => part.type === 'tool' && ['completed', 'error'].includes(part.state.status))
    .map((part) => `${part.tool} ${part.state.status}: ${(part.state.output ?? part.state.error ?? '').trim()}`)
  const detail = events.filter((event) => event.type === 'status' && event.detail).map((event) => event.detail).at(-1)
  const warnings = events.filter((event) => event.type === 'warning').map((event) => event.code)
  console.log(`PROOF ${run}: ${JSON.stringify({ status, text, tools, detail, warnings })}`)
  return { status, text, tools, detail, warnings, endedAt }
}

let failed = 0
const check = (what, met) => { console.log(`PROOF ${met ? 'ok  ' : 'FAIL'} ${what}`); if (!met) failed += 1 }

try {
  console.log(`PROOF Bridge ${version}, OpenCode ${opencode.split('/').slice(-3).join('/')}, waiting servers ${process.env.OPENCODE_STANDBY ?? 'on'}`)

  // 1. One tool call, then the end of the session.
  await open('good')
  assert.equal((await post('good', 'good-tool', 'MESSAGE-TOOL')).status, 202)
  let served = []
  await until('OpenCode to serve', () => { served = servers(); return served.length > 0 && alive(served[0].pid) })
  const above = chain(served[0].pid)
  console.log(`PROOF chain: ${above.map(short).join(' < ')}`)
  const good = await end('good-tool')
  check('the turn ends well with its tool call', good.status === 'done' && good.text === 'the word is HERON' && good.tools.length === 1 && good.tools[0].endsWith(' completed: RAN-TOOL'))
  assert.equal((await post('good', 'good-memory', 'MESSAGE-MEMORY')).status, 202)
  const memory = await end('good-memory')
  check('the session remembers it in the next turn', memory.text.includes('HERON') && memory.text.includes('MESSAGE-TOOL, MESSAGE-MEMORY'))
  assert.ok((await call('/v1/sessions/good/close', {})).ok)
  await until('the processes of the closed session to end', () => !above.some(alive), 10_000).catch(() => {})
  check('closing the session leaves none of its processes', !above.some(alive) && !alive(Number(readFileSync(join(root, 'tool.pid'), 'utf8'))))

  // 2. OpenCode is killed beside its running command.
  await open('killed')
  assert.equal((await post('killed', 'killed-first', 'MESSAGE-TOOL')).status, 202)
  assert.equal((await end('killed-first')).status, 'done')
  assert.equal((await post('killed', 'killed-work', 'MESSAGE-WORK')).status, 202)
  await until('the command to write', () => existsSync(commandPid) && lines() >= 2)
  const command = Number(readFileSync(commandPid, 'utf8'))
  const path = chain(command)
  console.log(`PROOF chain of the command: ${path.map(short).join(' < ')}`)
  if (process.env.EXPECT_PARENT === '1') check('the runner is held by a parent that outlives it', path.map(short).includes('runner-parent.mjs'))
  const target = path.find((pid) => servers().some((server) => server.pid === pid))
  assert.ok(target, 'no OpenCode above the command')
  let commandEndedAt
  const killedAt = Date.now()
  process.kill(target, 'SIGKILL')
  const watch = setInterval(() => { if (!commandEndedAt && !alive(command)) commandEndedAt = Date.now() }, 5)
  const killed = await end('killed-work')
  const atEnd = lines()
  const livesAtEnd = alive(command)
  await pause(3_000)
  clearInterval(watch)
  console.log(`PROOF the turn ended ${killed.endedAt - killedAt} ms after the kill; the command ${commandEndedAt ? `ended ${commandEndedAt - killedAt} ms after it` : 'still runs 3 s after the turn'}; lines ${atEnd}, 3 s later ${lines()}`)
  check('the turn fails and says why', killed.status === 'error' && !!killed.detail && !killed.warnings.includes('runner_restarted'))
  check('the command has ended when the turn ends, and writes no more', !livesAtEnd && lines() === atEnd)
  check('nothing of that runner is left', !path.some(alive))
  const refused = await post('killed', 'killed-next', 'MESSAGE-MEMORY')
  console.log(`PROOF the next message in that session: ${refused.status} ${(await refused.text()).slice(0, 300)}`)
  check('the next message is refused as an unknown session', refused.status >= 400)
  const session = await (await call('/v1/sessions/killed')).json()
  check('the session is reported unknown', session.status === 'unknown')

  // 3. The same folder goes on in a new session.
  await open('after')
  assert.equal((await post('after', 'after-tool', 'MESSAGE-TOOL')).status, 202)
  check('a new session in the same folder works', (await end('after-tool')).status === 'done')
  const late = servers().filter((server) => server.at > killedAt)
  console.log(`PROOF starts of OpenCode after the kill: ${late.map((server) => `${server.at - killedAt} ms, the command ${server.command}`).join(' | ') || 'none'}`)
  check('no OpenCode starts beside the old command', late.every((server) => server.command === 'ended'))
} catch (error) {
  failed += 1
  console.log(`PROOF FAIL ${error.stack}`)
} finally {
  await bridge.close()
  model.close()
}
await until('every runner process to end', () => runners().length === 0, 10_000).catch(() => {})
console.log(`PROOF left after the Bridge closed: ${runners().map(short).join(', ') || 'nothing'}`)
check('closing the Bridge leaves no runner process', runners().length === 0)
if (existsSync(commandPid) && alive(Number(readFileSync(commandPid, 'utf8')))) process.kill(Number(readFileSync(commandPid, 'utf8')), 'SIGKILL')
console.log(`PROOF ${failed === 0 ? 'all checks pass' : `${failed} checks fail`} on ${version}`)
process.exit(failed === 0 ? 0 : 1)
