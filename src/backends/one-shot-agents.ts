/**
 * How each one-shot agent the Bridge drives starts, takes MCP servers, names its session and reports usage
 * (one-shot.ts). Each entry was measured on the version agent-container's image pins
 * (`infra/nix/agent-clis.json`), against the Router's scripted model with no vendor login.
 *
 * - nanocode 0.7.0 (`nanocode exec`) takes its route from `NANOCODE_OPENAI_BASE_URL`, `NANOCODE_OPENAI_API_KEY`
 *   and `NANOCODE_MODELS_URL`. It prints the reply alone on stdout and `session <id>` on stderr, and `-r`
 *   resumes. It reads no MCP server configuration in `exec`, so a turn with MCP servers is refused. Its
 *   usage is in its OpenTelemetry traces, one `<NANOCODE_HOME>/log/otel/<time>-<pid>/traces.jsonl` per
 *   process: each completed model call's span carries `input_tokens` and `output_tokens`. The harness
 *   registry's row names the usage row that reads them (`events.usage`), decoded by harness-sessions.
 */
import { readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { USAGE_ROWS, UsageDecodeError, decodeUsage, usageState, type UsageRow } from '@tangle-network/harness-sessions'
import type { OneShotHarnessName } from '../config.js'
import { BackendError } from './types.js'
import type { OneShotAgent } from './one-shot.js'

const NANOCODE: HarnessRow = HARNESS_ROWS.nanocode

/** The usage row nanocode's registry row names: where it records its tokens and how they add up. */
const NANOCODE_USAGE = ((): UsageRow => {
  const row = (USAGE_ROWS as Readonly<Record<string, UsageRow>>)[NANOCODE.events.usage]
  if (!row) throw new Error(`nanocode's registry row names the usage row ${JSON.stringify(NANOCODE.events.usage)}, which harness-sessions does not have`)
  return row
})()

/** Sums the completed model calls' tokens in one nanocode process's trace export, read with the shared usage decoder. */
function nanocodeUsage(traces: string): { input: number; output: number } | null {
  let state = usageState()
  let input = 0, output = 0, calls = 0
  for (const line of traces.split('\n')) {
    let exported: unknown
    try { exported = JSON.parse(line) } catch { continue /* a partial last line */ }
    let decoded: ReturnType<typeof decodeUsage>
    // Counters the decoder cannot read leave the turn's usage unreported, never a guess.
    try { decoded = decodeUsage(NANOCODE_USAGE, exported, state) } catch (error) { if (error instanceof UsageDecodeError) return null; throw error }
    state = decoded.state
    if (decoded.usage?.input == null || decoded.usage.output == null) continue
    input += decoded.usage.input; output += decoded.usage.output; calls += 1
  }
  return calls > 0 ? { input, output } : null
}

const nanocode: OneShotAgent = {
  // The variables nanocode reads its route from, as its row's one-shot launch names them.
  envPassthroughKeys: [...(NANOCODE.wires.find((wire) => wire.kind === 'exec')?.envPassthrough ?? [])],
  async launch(turn) {
    if (turn.mcp) {
      throw new BackendError('nanocode reads no MCP server configuration in `nanocode exec`; send this turn without MCP servers', 'capability_denied')
    }
    const home = process.env.NANOCODE_HOME || join(homedir(), '.nanocode')
    const otel = join(home, 'log', 'otel')
    const before = new Set(await readdir(otel).catch(() => [] as string[]))
    const args = ['exec', '--harness', 'codex', '-C', turn.cwd]
    if (turn.model) args.push('-m', turn.model)
    if (turn.resume) args.push('-r', turn.resume)
    args.push('--', turn.prompt)
    return {
      args,
      stdout: (line) => ({ line }),
      stderr(line) {
        const session = /^session ([0-9a-f-]{36})$/u.exec(line.trim())
        return session ? { sessionId: session[1]! } : null
      },
      async after({ pid }) {
        // The process's own export directory ends in its pid; failing that, the one it created.
        const created = (await readdir(otel).catch(() => [] as string[])).filter((name) => !before.has(name))
        const mine = created.filter((name) => pid !== undefined && name.endsWith(`-${pid}`))
        const dir = mine.length === 1 ? mine[0] : created.length === 1 ? created[0] : undefined
        if (!dir) return null
        const usage = nanocodeUsage(await readFile(join(otel, dir, 'traces.jsonl'), 'utf8').catch(() => ''))
        return usage ? { usage } : null
      },
    }
  },
}

export const oneShotAgents: Record<OneShotHarnessName, OneShotAgent> = { nanocode }
