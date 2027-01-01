import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Every machine tests the same OpenCode, pinned in tests/runtime-consumer/package.json. A test that needs it skips
// without it, and on 25 Dec 2026 parts of release checks passed that way on a host that had none.
const opencode = process.env.OPENCODE_BIN ?? fileURLToPath(new URL(
  `./tests/runtime-consumer/node_modules/opencode-${process.platform}-${process.arch}/bin/opencode`, import.meta.url))
if (process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1' && !existsSync(opencode)) {
  throw new Error(`The tests need OpenCode, and ${opencode} does not exist. Run pnpm install, set OPENCODE_BIN, or skip its tests with CLI_BRIDGE_SKIP_REAL_OPENCODE=1.`)
}

export default defineConfig({
  test: {
    // Its real path: the filesystem jail shows a program there, and pnpm's node_modules holds a link.
    env: { OPENCODE_BIN: existsSync(opencode) ? realpathSync(opencode) : opencode },
    // These tests start real processes and compress tens of megabytes. The deploy check runs them on
    // shared machines, where Vitest's 5 s default held a deploy over a case that took 6.4 s.
    testTimeout: 30_000,
    reporters: ['default', {
      // On macOS and Windows a file that starts an agent program (tests/closed-network.ts) still passes with its other tests: say how many did not run it.
      onTestRunEnd(modules) {
        const files = modules.filter((module) => [...module.children.allTests('skipped')].some((test) => test.name.startsWith('NOT RUN: needs a closed network')))
        if (files.length) console.log(`NOT RUN: needs a closed network: ${files.length} of ${modules.length} files\n${files.map((file) => `  ${file.relativeModuleId}`).join('\n')}`)
      },
    }],
    exclude: [
      '**/node_modules/**',
      '**/.git/**',
      // A git worktree holds a second checkout of THIS repo, so every test file in it matches the
      // default include glob. Without these, a machine with two worktrees runs three full copies of
      // a suite whose tests spawn real CLI backends and containers, which is enough to exhaust it.
      '**/.claude/worktrees/**',
      '**/.worktrees/**',
    ],
  },
})
