/**
 * Runs `opencode serve` and offers its HTTP API on a unix socket the Bridge can reach.
 *
 * A jailed process runs in its own network namespace (`bwrap --unshare-net`), so the loopback port
 * `opencode serve` listens on is unreachable from the Bridge. A unix socket ignores network
 * namespaces: this shim, inside the jail, listens on a socket in a directory bound into the jail
 * and forwards each connection to the server's loopback port. Unjailed, it keeps the server off
 * a host port other local users could reach without its password.
 *
 * Plain Node with no dependencies, and .mjs, because the jail runs it with the Bridge's own `node`
 * before opencode starts, without the Bridge's TypeScript loader (as `jail/egress-shim.mjs`).
 *
 * argv: <socket> [--review-project <env-limit> <config-read-args...>] -- <opencode> serve [...args]
 * stdout: opencode's own lines, then one `{"type":"cli-bridge.opencode-serve","state":"ready"}`
 * line once the socket accepts connections.
 */

import { execFile, spawn } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'
import { connect, createServer } from 'node:net'

const argv = process.argv.slice(2)
const split = argv.indexOf('--')
const socketPath = argv[0]
const [bin, ...args] = argv.slice(split + 1)
const reviewProject = argv[1] === '--review-project'
if ((reviewProject ? split !== 6 : split !== 1) || !socketPath || !bin) {
  process.stderr.write('opencode-serve-socket: usage: <socket> -- <opencode> serve [...args]\n')
  process.exit(2)
}

let child
const startup = new AbortController()
const stop = signal => {
  startup.abort()
  child?.kill(signal)
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal))
// A server started before its turn has no run record a restarted Bridge could stop it from, so it follows the
// Bridge's end of this pipe instead.
if (reviewProject || process.env.OPENCODE_SERVE_SOCKET_FOLLOW_STDIN === '1') {
  process.stdin.on('error', () => stop('SIGTERM'))
  process.stdin.on('end', () => stop('SIGTERM'))
  process.stdin.resume()
}

if (reviewProject) {
  try {
    const { reviewedProjectConfig } = await import('./opencode-policy-config.mjs')
    const { stdout } = await promisify(execFile)(bin, argv.slice(3, split), {
      env: { ...process.env, OPENCODE_DB: ':memory:' }, encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024, timeout: 15_000, signal: startup.signal, killSignal: 'SIGKILL',
    })
    const output = stripVTControlCharacters(stdout)
    const config = JSON.parse(output.slice(output.indexOf('{')))
    const content = reviewedProjectConfig(config, process.env.OPENCODE_CONFIG_CONTENT)
    if (Buffer.byteLength(content) > Number(argv[2])) throw new Error('config limit exceeded')
    process.env.OPENCODE_CONFIG_CONTENT = content
  } catch {
    if (!startup.signal.aborted) process.stderr.write('opencode could not prepare the resolved project permissions\n')
    process.exit(1)
  }
}
if (startup.signal.aborted) process.exit(1)
child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'inherit'] })
let server = null
let buffered = ''
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk)
  if (server) return
  buffered += chunk.toString('utf8')
  const listening = /opencode server listening on http:\/\/127\.0\.0\.1:(\d+)/u.exec(buffered)
  if (!listening) {
    buffered = buffered.slice(-4096)
    return
  }
  const port = Number(listening[1])
  // Half-open: a client that ends its request side still receives the reply.
  server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect(port, '127.0.0.1')
    const close = () => { client.destroy(); upstream.destroy() }
    client.on('error', close)
    upstream.on('error', close)
    client.pipe(upstream).pipe(client)
  })
  server.on('error', (error) => {
    process.stderr.write(`opencode-serve-socket: ${error.message}\n`)
    child.kill('SIGTERM')
    process.exitCode = 1
  })
  server.listen(socketPath, () => {
    process.stdout.write(`${JSON.stringify({ type: 'cli-bridge.opencode-serve', state: 'ready' })}\n`)
  })
})

child.on('error', (error) => {
  process.stderr.write(`opencode-serve-socket: ${error.message}\n`)
  process.exit(127)
})
child.on('exit', (code, signal) => {
  server?.close()
  // Re-raise the child's signal; the forwarding handlers would swallow it.
  if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal) }
  else process.exit(code ?? 1)
})
