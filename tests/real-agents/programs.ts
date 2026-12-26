/**
 * The real program of every agent the Bridge drives. The tests start the versions pinned in package.json beside this
 * file, the ones agent-container's image ships, so every machine tests the same programs. Each path reaches the tests
 * as `<NAME>_BIN`, the variable the Bridge itself reads (vitest.config.ts, tools/affected-tests.mjs).
 */
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { localBackends } from '../../src/config.js'

type Agent = typeof localBackends[number]['name']

/** The program's file under node_modules, or why the release check cannot start one. */
const agents: Record<Agent, { file: string } | { skip: string }> = {
  claude: { file: '@anthropic-ai/claude-code-linux-x64/claude' },
  codex: { file: '../../../node_modules/@openai/codex/bin/codex.js' },
  opencode: { file: `opencode-${process.platform}-${process.arch}/bin/opencode` },
  kimi: { file: '@moonshot-ai/kimi-code/dist/main.mjs' },
  gemini: { file: '@google/gemini-cli/bundle/gemini.js' },
  pi: { file: '@earendil-works/pi-coding-agent/dist/bundle/cli.js' },
  prime: { file: 'prime-agent/prime-agent' },
  copilot: { file: '@github/copilot-linux-x64/copilot' },
  qwen: { file: '@qwen-code/qwen-code/cli-entry.js' },
  grok: { file: '@xai-official/grok/bin/grok' },
  dsh: { file: '@deepseek-ai/dsh/lib/bin.js' },
  goose: { file: 'goose/goose' },
  droid: { file: '@factory/cli-linux-x64-baseline/bin/droid' },
  openclaw: { file: 'openclaw/openclaw.mjs' },
  amp: { skip: 'Amp answers only through an Amp account (amp login)' },
  hermes: { skip: 'Hermes is a Python program that no npm package carries' },
  nanocode: { skip: 'nanocode 0.7.0 is a bare compressed file that no npm package carries' },
  exo: { skip: 'Exo publishes no program: it has to be compiled from source' },
}

/** Every agent's program, or the reason it has none here. A pinned program that is not installed throws. */
export function realAgents(): Record<Agent, { bin: string } | { skip: string }> {
  const missing: string[] = []
  const found = Object.fromEntries(Object.entries(agents).map(([name, agent]) => {
    const off = `CLI_BRIDGE_SKIP_REAL_${name.toUpperCase()}`
    if (process.env[off] === '1') return [name, { skip: `${off}=1` }]
    if ('skip' in agent) return [name, agent]
    const file = process.env[`${name.toUpperCase()}_BIN`] ?? fileURLToPath(new URL(`./node_modules/${agent.file}`, import.meta.url))
    // Its real path: the filesystem jail shows a program there, and pnpm's node_modules holds a link.
    if (existsSync(file)) return [name, { bin: realpathSync(file) }]
    if (process.platform !== 'linux' || process.arch !== 'x64') return [name, { skip: `not pinned for ${process.platform}-${process.arch}` }]
    missing.push(`${name} (${file})`)
    return [name, { skip: 'not installed' }]
  }))
  if (missing.length > 0) {
    throw new Error(`The tests need the real program of ${missing.join(', ')}. Run pnpm install, set <NAME>_BIN, `
      + 'or skip one with CLI_BRIDGE_SKIP_REAL_<NAME>=1.')
  }
  return found as ReturnType<typeof realAgents>
}

/** `<NAME>_BIN` of every program that is here. */
export function realAgentEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(realAgents()).flatMap(([name, agent]) => 'bin' in agent ? [[`${name.toUpperCase()}_BIN`, agent.bin]] : []))
}
