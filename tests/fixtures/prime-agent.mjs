#!/usr/bin/env node
/**
 * A stand-in for prime-agent 0.10.5 with the three rules the Bridge has to serve, and no agent behind them:
 * - it calls the model that the agent dir's models.json names, through the proxy its own environment names;
 * - a run's daemon, in a session of its own at `--daemon-socket`, holds the session's lease until it is shut down,
 *   and a run whose session another live daemon holds is refused;
 * - `shutdown` takes its daemon from PRIME_AGENT_DAEMON_SOCKET and refuses `--daemon-socket`.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined

if (args.includes('--version')) console.log('0.10.5')
else if (args[0] === 'shutdown') shutdown()
else if (flag('--mode') === 'daemon') daemon()
else serve()

function shutdown() {
  if (args.includes('--daemon-socket')) { console.error('unknown option --daemon-socket'); process.exit(2) }
  net.connect(process.env.PRIME_AGENT_DAEMON_SOCKET, function () { this.write('shutdown\n') })
    .on('close', () => process.exit(0)).on('error', () => {})
}

/** Only the line `shutdown` sends ends it: a client that merely connects does not. */
function daemon() {
  net.createServer((socket) => {
    readline.createInterface({ input: socket.on('error', () => {}) }).on('line', (line) => { if (line === 'shutdown') process.exit(0) })
  }).listen(flag('--daemon-socket'))
}

/** Start this run's daemon and take the session's lease for it. */
async function lease() {
  const file = join(flag('--session-dir'), 'lease'), socket = flag('--daemon-socket')
  if (existsSync(file)) {
    let held = true
    try { process.kill(Number(readFileSync(file, 'utf8')), 0) } catch { held = false }
    if (held) throw new Error('This session is currently open in another Rust build of Prime Agent')
  }
  const daemon = spawn(process.execPath, [fileURLToPath(import.meta.url), '--mode', 'daemon', '--daemon-socket', socket], { detached: true, stdio: 'ignore' })
  daemon.unref()
  writeFileSync(file, String(daemon.pid))
  while (!existsSync(socket)) await new Promise((resolve) => setTimeout(resolve, 10))
}

/** One streamed chat completion: its text, or a note that the model called a tool. */
function complete([provider, model], prompt) {
  const { baseUrl, apiKey } = JSON.parse(readFileSync(join(process.env.PRIME_AGENT_CODING_AGENT_DIR, 'models.json'), 'utf8')).providers[provider]
  const url = new URL(`${baseUrl}/chat/completions`)
  const proxy = url.hostname !== '127.0.0.1' && process.env.HTTP_PROXY ? new URL(process.env.HTTP_PROXY) : undefined
  return new Promise((resolve, reject) => {
    http.request({ host: (proxy ?? url).hostname, port: (proxy ?? url).port, path: proxy ? url.href : url.pathname, method: 'POST',
      headers: { host: url.host, authorization: `Bearer ${process.env[apiKey]}`, 'content-type': 'application/json' } }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += chunk }).on('end', () => {
        if (response.statusCode !== 200) return reject(new Error(`model answered ${response.statusCode}`))
        const deltas = body.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)).choices[0].delta)
        resolve(deltas.map((delta) => delta.content ?? '').join('') || 'called a tool')
      })
    }).on('error', () => reject(new Error('Connection error.')))
      .end(JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: prompt }] }))
  })
}

function serve() {
  let model
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const methods = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
    'session/new': async () => { await lease(); return { sessionId: 'prime-stand-in' } },
    'session/load': async () => { await lease(); return {} },
    'session/set_config_option': ({ configId, value }) => {
      model = JSON.parse(value)
      return { configOptions: [{ id: configId, type: 'select', category: 'model', currentValue: value }] }
    },
    'session/prompt': async ({ sessionId, prompt }) => {
      const text = await complete(model, prompt[0].text)
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
      return { stopReason: 'end_turn' }
    },
  }
  readline.createInterface({ input: process.stdin }).on('line', async (line) => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    try {
      if (!methods[method]) throw new Error(`method not found: ${method}`)
      send({ id, result: await methods[method](params) })
    } catch (error) { send({ id, error: { code: -32603, message: error.message } }) }
  })
}
