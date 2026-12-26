import { defineConfig } from 'vitest/config'
import { realAgentEnv } from './tests/real-agents/programs.ts'

export default defineConfig({
  test: {
    // The real programs the tests start, and a failure here when one is not installed: on 25 Dec 2026 parts of release
    // checks passed on a host that had none, because their tests skip without it.
    env: realAgentEnv(),
    // These tests start real processes and compress tens of megabytes. The deploy check runs them on
    // shared machines, where Vitest's 5 s default held a deploy over a case that took 6.4 s.
    testTimeout: 30_000,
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
