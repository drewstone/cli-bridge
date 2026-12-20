/**
 * How each ACP agent the Bridge drives starts, takes MCP servers, reports usage and takes input for a
 * running turn, as the harness registry's ACP launch (`WireLaunch` of kind `acp`): the shape the shared
 * wire drivers read. Grok's launch is its registry row's. The others are kept here, each for a stated
 * reason, until their row can be read:
 *
 * - GitHub Copilot CLI, Qwen Code and DeepSeek Harness have no registry row yet.
 * - hermes has one, written from the sandbox's ACP backend: its launch sets
 *   `HERMES_INFERENCE_PROVIDER=openrouter` and counts usage as running totals. A Bridge user's hermes
 *   answers from the provider its own configuration names (`~/.hermes/config.yaml`), which that variable
 *   would override, so the Bridge keeps its measured launch until the row's is the agent's alone.
 *
 * Each entry was measured on the version agent-container's image pins (`infra/nix/agent-clis.json`),
 * against the Router's scripted model with no vendor login.
 *
 * - GitHub Copilot CLI 1.0.113 (`copilot --acp`) runs on an OpenAI-compatible route from its
 *   `COPILOT_PROVIDER_*` variables with `COPILOT_OFFLINE=true`. It ignores `mcpServers` in
 *   `session/new`; it loads them from `--additional-mcp-config @<file>`, each entry naming its
 *   transport. Its `session/prompt` result's usage totals every prompt the process has answered. A
 *   second `session/prompt` ends the running one (`stopReason: cancelled`) and is answered in the
 *   same session. `--allow-all` runs every tool without `session/request_permission`.
 * - Qwen Code 0.28.0 (`qwen --acp`) runs on `OPENAI_*`. It discovers MCP servers in the background
 *   after `session/new`, so a prompt sent at once sees none of their tools; with
 *   `QWEN_CODE_LEGACY_MCP_BLOCKING=1` it answers `session/new` once their tools are listed. It reports
 *   each model call's usage as `_meta.usage` on an empty `agent_message_chunk`, none on the prompt
 *   result. A second `session/prompt` ends the running one, as Copilot's does. `--approval-mode yolo`
 *   runs every tool without asking.
 * - Grok 2.0.13 (`grok agent stdio`, the agent-host that `grok` and `cursor-agent` both run since Cursor's
 *   switch to Grok Build) signs in with a Cursor API key (`CURSOR_API_KEY`, which the Bridge reads from its
 *   owner-only token file, lib/cursor-auth.ts), an xAI key or a stored `grok login`. One turn under a Cursor key
 *   reaches api2.cursor.sh and api3.cursor.sh. Its `session/new` takes the profile's prompt as `_meta.rules`
 *   (appended to its system prompt) and `_meta.systemPromptOverride` (replacing it); a resumed session keeps
 *   them. `session/set_config_option` (`model`, `reasoning_effort`, a bare string value) selects the session's
 *   model from the ones its `configOptions` list and that model's effort; an unlisted model is refused. It
 *   reports usage as `_meta.usage` on the prompt result, naming reasoning `reasoningTokens` and cache writes
 *   `cacheCreationTokens`. A second `session/prompt` waits behind the running one (`_x.ai/queue/changed`),
 *   so a steer cancels the running prompt first. `--always-approve` runs every tool without asking.
 * - DeepSeek Harness 0.2.2-rc.1 (`dsh --profile acp`) takes its provider route and model from a profile
 *   patch, such as `~/.dsh/cordis.patch.yml`, and mounts stdio and HTTP MCP servers from `session/new`.
 *   Its ACP answers carry no token counts (`usage_update` is context occupancy, `used` and `size`, and
 *   the prompt result a stop reason alone); the session's running totals are in its projection cache
 *   (dsh-usage.ts), which the Bridge reads for each turn's usage. It refuses a second `session/prompt`
 *   while one is in flight ("a prompt is already in flight for this session"), so a steer cancels the
 *   running prompt and waits for its `cancelled` answer before it prompts. The Bridge turns off its
 *   session telemetry export (`DSH_TELEMETRY_MODE=DISABLED`).
 * - hermes 0.23.2 (`hermes acp`) steers with its own `/steer` command (live-session-native.ts) and reports a
 *   prompt's usage on its result.
 *
 * What only the Bridge does for an agent (a credential it reads from an owner-only file, a second model-id
 * prefix, a usage record outside ACP, the session controls its `session/new` takes) is launch preparation,
 * keyed by backend name in `acpAgentHooks`; none of it is part of a launch.
 */

import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { HarnessRow, WireLaunch } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import type { AcpHarnessName } from '../config.js'
import type { AcpSessionControls, AcpUsageSource } from './live-session-native.js'
import { dshSessionUsage } from './dsh-usage.js'
import { cursorEnvironment } from '../lib/cursor-auth.js'

/** One agent's ACP launch, in the registry's shape. */
export type AcpLaunch = Extract<WireLaunch, { kind: 'acp' }>

/** What the Bridge itself prepares for an agent's launch. */
export interface AcpAgentHooks {
  /** Adds the agent's credential to its environment from an owner-only file, never argv (Grok's Cursor key). */
  credentials?: (env: NodeJS.ProcessEnv) => Promise<NodeJS.ProcessEnv>
  /** Further model-id prefixes that reach this agent, such as `cursor` for Grok. */
  aliases?: string[]
  /** How a session takes the profile's model, reasoning effort and prompt; without it they are refused. */
  session?: AcpSessionControls
  /** The agent's own record of its token counts, for a launch whose `usage` is `session-store`. */
  usageSource?: AcpUsageSource
}

/** The ACP launch of a registry row. */
function rowAcpLaunch(row: HarnessRow): AcpLaunch {
  const launch = row.wires.find((wire): wire is AcpLaunch => wire.kind === 'acp')
  if (!launch) throw new Error(`the registry row of ${row.names.id} has no ACP launch`)
  return launch
}

export const acpAgentLaunch: Record<AcpHarnessName, AcpLaunch> = {
  hermes: { kind: 'acp', args: ['acp'], steer: { command: '/steer' }, mcp: 'session', usage: 'prompt-result', load: 'load' },
  dsh: {
    kind: 'acp',
    args: ['--profile', 'acp'],
    env: { DSH_TELEMETRY_MODE: 'DISABLED' },
    envPassthrough: ['DSH_HOME', 'DSH_PERMISSION_MODE'],
    steer: 'interrupt',
    mcp: 'session',
    usage: 'session-store',
    load: 'load',
  },
  copilot: {
    kind: 'acp',
    args: ['--acp'],
    unattendedArgs: ['--acp', '--allow-all'],
    envPassthrough: ['COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_TYPE', 'COPILOT_PROVIDER_API_KEY', 'COPILOT_PROVIDER_BEARER_TOKEN',
      'COPILOT_PROVIDER_WIRE_API', 'COPILOT_PROVIDER_MODEL_ID', 'COPILOT_PROVIDER_WIRE_MODEL', 'COPILOT_PROVIDER_AZURE_API_VERSION',
      'COPILOT_PROVIDER_HEADERS', 'COPILOT_PROVIDER_MAX_PROMPT_TOKENS', 'COPILOT_PROVIDER_MAX_OUTPUT_TOKENS', 'COPILOT_MODEL',
      'COPILOT_OFFLINE', 'COPILOT_AUTO_UPDATE'],
    steer: 'prompt',
    mcp: { configArgs: ['--additional-mcp-config', '@{path}'] },
    usage: 'prompt-result',
    cumulativeUsage: true,
    load: 'load',
  },
  qwen: {
    kind: 'acp',
    args: ['--acp'],
    unattendedArgs: ['--acp', '--approval-mode', 'yolo'],
    env: { QWEN_CODE_LEGACY_MCP_BLOCKING: '1' },
    steer: 'prompt',
    mcp: 'session',
    usage: 'chunk-meta',
    load: 'load',
  },
  grok: rowAcpLaunch(HARNESS_ROWS.grok),
}

export const acpAgentHooks: Partial<Record<AcpHarnessName, AcpAgentHooks>> = {
  dsh: { usageSource: dshSessionUsage },
  grok: {
    credentials: cursorEnvironment,
    // Cursor's CLI is this agent now: a `cursor/<model>` caller reaches the same backend.
    aliases: ['cursor'],
    // Grok's row does not yet say how its ACP session takes a model, an effort or a prompt.
    session: { models: true, prompt: { replace: 'systemPromptOverride', append: 'rules' } },
  },
}
