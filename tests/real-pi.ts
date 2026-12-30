/**
 * The Pi every machine tests: 1.0.2, the version scripts/install-harness.sh installs, pinned in
 * tests/runtime-consumer/package.json so that no `pnpm` script finds it on PATH. A missing Pi fails the test file that
 * needs it, and no variable names another: a user's own Pi or prime-agent is never started.
 *
 * Pi starts only where the network is closed, and this file tries the network instead of believing a setting. On an open
 * one `piRuns` is false and `piBin` names nothing that exists, and `inClosedNetwork` runs the test file once more in a
 * box that has 127.0.0.1 and nothing else. Where no box opens, that test is skipped as NOT RUN, and vitest.config.ts
 * counts those files at the end; the release check (tools/affected-tests.mjs) sets CLI_BRIDGE_REQUIRE_CLOSED_NETWORK=1,
 * and there it fails.
 */
import { execFile, spawnSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { it } from 'vitest'

process.env.PI_OFFLINE = '1' // no catalog refresh, version check, package update or tool download
process.env.PI_TELEMETRY = '0' // no install report
delete process.env.PI_BIN
delete process.env.PRIME_BIN

const pinned = fileURLToPath(new URL(
  './runtime-consumer/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url))
if (!existsSync(pinned)) throw new Error(`The tests need Pi, and ${pinned} does not exist. Run pnpm install.`)

/** Whether the kernel has no route to `address`. A UDP `connect` looks the route up and sends nothing. */
const unreachable = (type: 'udp4' | 'udp6', address: string) => new Promise<boolean>((resolve) => {
  const socket = createSocket(type)
  // Any other error proves nothing, and counts as a way out.
  const answer = (error?: NodeJS.ErrnoException) => resolve(['ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error?.code ?? ''))
  socket.on('error', answer).connect(443, address, (error?: Error) => { socket.close(); answer(error) })
})
const closed = await unreachable('udp4', '1.1.1.1') && await unreachable('udp6', '2606:4700:4700::1111')

/** Whether a test may start Pi here. */
export const piRuns = process.platform === 'linux' && closed
/** The pinned Pi itself, for the one test a person switches on by hand to talk to a paid model. */
export const pinnedPi = realpathSync(pinned)
export const piBin = piRuns ? pinnedPi : '/NOT-RUN-needs-a-closed-network/pi'
/** What a read jail must show beside Pi's own directory: the tree of its dependencies, in pnpm's shared store `links/`. */
export const piReadPaths = [/^(.*?\/(?:links|node_modules))\//u.exec(pinnedPi)?.[1]].filter((path) => path !== undefined)

const BOX = ['--dev-bind', '/', '/', '--unshare-net', '--die-with-parent', '--setenv', 'CLI_BRIDGE_IN_CLOSED_NETWORK', '1']

/** Call once in every file that starts Pi, with its `import.meta.url`. */
export function inClosedNetwork(url: string): void {
  if (piRuns) return
  if (process.env.CLI_BRIDGE_IN_CLOSED_NETWORK) throw new Error('The box without a network still has a way out.')
  const opens = process.env.CLI_BRIDGE_REQUIRE_CLOSED_NETWORK === '1' || spawnSync('bwrap', [...BOX, 'true']).status === 0
  it.skipIf(!opens)(opens ? 'passes with Pi, in a box without a network' : 'NOT RUN: needs a closed network', async () => {
    const { CLI_BRIDGE_REAL_PI_ROUTER_TESTS: _paid, ...env } = process.env
    const root = fileURLToPath(new URL('..', import.meta.url))
    const output = await new Promise<string>((resolve, reject) => {
      execFile('bwrap', [...BOX, process.execPath, 'node_modules/vitest/vitest.mjs', 'run', fileURLToPath(url)],
        { cwd: root, env: { ...env, NO_COLOR: '1' }, maxBuffer: 64 * 1024 * 1024, timeout: 590_000, killSignal: 'SIGKILL' },
        (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve(stdout))
    })
    console.log(output)
  }, 600_000)
}
