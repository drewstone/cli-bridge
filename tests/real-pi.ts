/**
 * The Pi every machine tests: 1.0.2, the version scripts/install-harness.sh installs, pinned in
 * tests/runtime-consumer/package.json so that no `pnpm` script finds it on PATH. PI_BIN names another.
 * A missing Pi fails the test file that needs it.
 */
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const named = process.env.PI_BIN?.trim() || fileURLToPath(new URL(
  './runtime-consumer/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url))
if (!existsSync(named)) throw new Error(`The tests need Pi, and ${named} does not exist. Run pnpm install, or set PI_BIN.`)

export const piBin = realpathSync(named)
/** What a read jail must show beside Pi's own directory: the tree of its dependencies, in pnpm's shared store `links/`. */
export const piReadPaths = [/^(.*?\/(?:links|node_modules))\//u.exec(piBin)?.[1]].filter((path) => path !== undefined)
