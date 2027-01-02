/**
 * The Pi every machine tests: 1.0.2, the version scripts/install-harness.sh installs, pinned in
 * tests/runtime-consumer/package.json and, with its checksum, in pnpm-lock.yaml. `pnpm install` fetches it before any
 * test; neither it nor its sibling packages have install scripts, and pnpm-workspace.yaml allows none of theirs.
 * It starts only in the box of closed-network.ts.
 */
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inBox, packageTree } from './closed-network.js'

const pinned = fileURLToPath(new URL('./runtime-consumer/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url))
if (!existsSync(pinned)) throw new Error(`The tests need Pi, and ${pinned} does not exist. Run pnpm install.`)

export const piBin = inBox ? realpathSync(pinned) : '/NOT-RUN-needs-a-closed-network/pi'
/** What a read jail must show beside Pi's own directory: the tree of its dependencies. */
export const piReadPaths = packageTree(pinned)
