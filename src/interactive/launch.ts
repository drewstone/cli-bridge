/**
 * How each runner's own terminal UI is started: from the harness registry's rows, the same rows the
 * sandbox sidecar launches from, so one start request means the same thing in both places.
 *
 * A row with a terminal launch (`row.tui`) names the arguments that open the UI and the ones that seed an
 * opening prompt, which the runner submits itself when it is ready, so nothing races its input. Its
 * binary is `row.names.binary`, or the one this Bridge is configured with for that backend. A runner
 * whose headless launch takes a caller's session id (`session.contract.identity`) is given one here too,
 * which makes its record exact to find; that holds where the bare binary is the UI, not where the UI is
 * a subcommand with arguments of its own. The model is the row's model flag under the same rule.
 *
 * The runner starts with the Bridge user's own environment: home, login, settings, skills, hooks,
 * MCP servers and memory files. Nothing from the profile is written anywhere.
 */

import { randomUUID } from 'node:crypto'
import type { AgentProfile, HarnessType } from '@tangle-network/agent-interface'
import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { Control, ControlSlot, HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import type { Config } from '../config.js'

/** A harness whose registry row declares a terminal launch. */
export type InteractiveRunner = HarnessRow['names']['id']

type TerminalLaunch = Extract<HarnessRow['tui'], { promptArgv: unknown }>

interface RunnerLaunch {
  row: HarnessRow
  tui: TerminalLaunch
  /** Arguments that hand the runner the session id the Bridge chose, with `{id}` to fill. */
  sessionIdArgs: readonly string[] | null
  /** Arguments that select the model, with `{model}` to fill. */
  modelArgs: readonly string[] | null
}

const flagArgs = (control: Control | undefined): readonly string[] | null => control?.via === 'flag' ? control.args : null

/** A control's flag: the one every wire takes, else the one-shot launch's, which the same binary reads. */
function slotFlag(slot: ControlSlot): readonly string[] | null {
  return 'via' in slot ? flagArgs(slot) : flagArgs(slot.exec)
}

function runnerLaunch(row: HarnessRow): RunnerLaunch | null {
  if ('via' in row.tui) return null
  // Flags of the bare binary do not carry over to a subcommand that is the UI (`openclaw tui`).
  const bare = row.tui.args.length === 0
  const identity = row.session.kind === 'native' ? row.session.contract.identity : null
  return {
    row,
    tui: row.tui,
    sessionIdArgs: bare && identity?.kind === 'pre-minted' ? identity.args : null,
    modelArgs: bare ? slotFlag(row.controls.model) : null,
  }
}

const RUNNERS: ReadonlyMap<string, RunnerLaunch> = new Map(Object.values(HARNESS_ROWS as Readonly<Record<string, HarnessRow>>)
  .flatMap((row) => { const launch = runnerLaunch(row); return launch ? [[row.names.id, launch] as const] : [] }))

/**
 * The binary of a runner: the one this Bridge is configured with for the row's backend (`<NAME>_BIN`),
 * else the row's own.
 */
export function interactiveBinary(config: Config, runner: InteractiveRunner): string {
  const row = RUNNERS.get(runner)?.row
  const configured = row?.names.bridge ? (config as unknown as Record<string, unknown>)[`${row.names.bridge}Bin`] : undefined
  return typeof configured === 'string' && configured.length > 0 ? configured : row?.names.binary ?? runner
}

/** Profile fields a terminal session can honour: identity, and the model as a launch argument. */
const APPLIED_PROFILE_FIELDS = new Set(['harness', 'model', 'name', 'description', 'version', 'tags', 'metadata'])

/**
 * The calling Claude Code session's identity. A Bridge started from inside one inherits these, and a
 * nested claude that sees them attaches to the parent's messaging socket.
 */
const PARENT_SESSION_ENV_KEYS = [
  'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID',
] as const

export class InteractiveLaunchRefused extends Error {}

export function interactiveRunners(): InteractiveRunner[] {
  return [...RUNNERS.keys()] as InteractiveRunner[]
}

export function isInteractiveRunner(harness: HarnessType | string | undefined): harness is InteractiveRunner {
  return typeof harness === 'string' && RUNNERS.has(harness)
}

export interface InteractiveLaunch {
  runner: InteractiveRunner
  command: string
  args: string[]
  model?: string
  /** The session id the runner was told to use, when it accepts one. */
  nativeSessionId?: string
}

export function resolveInteractiveLaunch(config: Config, profile: AgentProfile, prompt: string | undefined): InteractiveLaunch {
  const runner = profile.harness
  if (!isInteractiveRunner(runner)) {
    throw new InteractiveLaunchRefused(
      `harness ${JSON.stringify(runner)} has no terminal session through the Bridge; supported: ${interactiveRunners().join(', ')}`)
  }
  const unapplied = Object.keys(profile).filter((key) => !APPLIED_PROFILE_FIELDS.has(key)).sort()
  if (unapplied.length > 0) {
    throw new InteractiveLaunchRefused(
      `a terminal session runs with the Bridge user's own setup and does not apply profile field(s): ${unapplied.join(', ')}`)
  }
  const model = typeof profile.model?.default === 'string' && profile.model.default.length > 0 ? profile.model.default : undefined
  const launch = RUNNERS.get(runner)!
  if (model && !launch.modelArgs) {
    throw new InteractiveLaunchRefused(
      `the terminal launch of ${runner} takes no model argument; start it without profile.model and select the model in ${runner} itself`)
  }
  if (prompt && !launch.tui.promptArgv) {
    throw new InteractiveLaunchRefused(`the terminal launch of ${runner} takes no opening prompt; start it without one and type the prompt`)
  }
  if (prompt?.startsWith('-') && !endsOptions(launch.tui.promptArgv)) {
    throw new InteractiveLaunchRefused(
      `the terminal launch of ${runner} would read an opening prompt that starts with "-" as an option; start it without one and type the prompt`)
  }
  const nativeSessionId = launch.sessionIdArgs ? randomUUID() : undefined
  // One pass per argument, so a prompt or a model that spells a placeholder is never read as one.
  const fill = (args: readonly string[], name: string, value: string): string[] => args.map((arg) => arg.replaceAll(`{${name}}`, () => value))
  return {
    runner,
    command: interactiveBinary(config, runner),
    args: [
      ...launch.tui.args,
      ...(nativeSessionId && launch.sessionIdArgs ? fill(launch.sessionIdArgs, 'id', nativeSessionId) : []),
      ...(model && launch.modelArgs ? fill(launch.modelArgs, 'model', model) : []),
      ...(prompt && launch.tui.promptArgv ? fill(launch.tui.promptArgv, 'prompt', prompt) : []),
    ],
    ...(model ? { model } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
  }
}

/** Whether the launch ends the runner's options (`--`) before the prompt, so the prompt is never read as one. */
function endsOptions(promptArgv: readonly string[] | null): boolean {
  const slot = promptArgv?.findIndex((arg) => arg.includes('{prompt}')) ?? -1
  return slot > 0 && promptArgv!.slice(0, slot).includes('--')
}

/** The Bridge's own environment, as a terminal the runner can draw in. */
export function interactiveEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  for (const key of PARENT_SESSION_ENV_KEYS) delete next[key]
  // The client's terminal is unknown here; every terminal this stream reaches speaks xterm's language.
  next.TERM = 'xterm-256color'
  return next
}
