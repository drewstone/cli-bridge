/**
 * The Pi every machine tests: 1.0.2, the version scripts/install-harness.sh installs, pinned in
 * tests/runtime-consumer/package.json so that no `pnpm` script finds it on PATH. A missing Pi fails the test file that
 * needs it, and no variable names another: a user's own Pi or prime-agent is never started.
 *
 * Every ordinary run on Linux starts this Pi, so it must not call out by itself. PI_OFFLINE stops its catalog refresh,
 * version check, package updates and tool downloads; PI_TELEMETRY its install report. The Bridge hands both to Pi.
 */
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

process.env.PI_OFFLINE = '1'
process.env.PI_TELEMETRY = '0'
delete process.env.PI_BIN
delete process.env.PRIME_BIN

const pinned = fileURLToPath(new URL(
  './runtime-consumer/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url))
if (!existsSync(pinned)) throw new Error(`The tests need Pi, and ${pinned} does not exist. Run pnpm install.`)

export const piBin = realpathSync(pinned)
/** What a read jail must show beside Pi's own directory: the tree of its dependencies, in pnpm's shared store `links/`. */
export const piReadPaths = [/^(.*?\/(?:links|node_modules))\//u.exec(piBin)?.[1]].filter((path) => path !== undefined)
