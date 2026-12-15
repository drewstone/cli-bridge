/**
 * How each runner's own terminal UI is started.
 *
 * The bare binary is the terminal UI; a subcommand or a print flag is the headless form the other
 * backends use. An opening prompt is passed the way the runner's own command line takes one, so the
 * runner submits it when it is ready and nothing races its input. This is the same table the sandbox
 * sidecar launches from, so one start request means the same thing in both places.
 *
 * The runner starts with the Bridge user's own environment: home, login, settings, skills, hooks,
 * MCP servers and memory files. Nothing from the profile is written anywhere.
 */

import { randomUUID } from 'node:crypto'
import type { AgentProfile, HarnessType } from '@tangle-network/agent-interface'
import type { Config } from '../config.js'

export type InteractiveRunner = 'claude-code' | 'codex' | 'pi' | 'opencode'

interface RunnerLaunch {
  bin: (config: Config) => string
  /** Arguments for the terminal UI, the opening prompt last. */
  args: (input: { prompt?: string; model?: string; nativeSessionId?: string }) => string[]
  /** True when the runner lets the caller choose its session id, which makes its record exact to find. */
  choosesSessionId: boolean
}

const RUNNERS: Record<InteractiveRunner, RunnerLaunch> = {
  'claude-code': {
    bin: (config) => config.claudeBin,
    args: ({ prompt, model, nativeSessionId }) => [
      ...(nativeSessionId ? ['--session-id', nativeSessionId] : []),
      ...(model ? ['--model', model] : []),
      ...(prompt ? [prompt] : []),
    ],
    choosesSessionId: true,
  },
  codex: {
    bin: (config) => config.codexBin,
    args: ({ prompt, model }) => [...(model ? ['--model', model] : []), ...(prompt ? [prompt] : [])],
    choosesSessionId: false,
  },
  pi: {
    bin: (config) => config.piBin,
    args: ({ prompt, model, nativeSessionId }) => [
      ...(nativeSessionId ? ['--session-id', nativeSessionId] : []),
      ...(model ? ['--model', model] : []),
      ...(prompt ? ['--', prompt] : []),
    ],
    choosesSessionId: true,
  },
  opencode: {
    bin: (config) => config.opencodeBin,
    args: ({ prompt, model }) => [...(model ? ['--model', model] : []), ...(prompt ? ['--prompt', prompt] : [])],
    choosesSessionId: false,
  },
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
  return Object.keys(RUNNERS) as InteractiveRunner[]
}

export function isInteractiveRunner(harness: HarnessType | string | undefined): harness is InteractiveRunner {
  return typeof harness === 'string' && Object.hasOwn(RUNNERS, harness)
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
  const launch = RUNNERS[runner]
  const nativeSessionId = launch.choosesSessionId ? randomUUID() : undefined
  return {
    runner,
    command: launch.bin(config),
    args: launch.args({ ...(prompt ? { prompt } : {}), ...(model ? { model } : {}), ...(nativeSessionId ? { nativeSessionId } : {}) }),
    ...(model ? { model } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
  }
}

/** The Bridge's own environment, as a terminal the runner can draw in. */
export function interactiveEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  for (const key of PARENT_SESSION_ENV_KEYS) delete next[key]
  // The client's terminal is unknown here; every terminal this stream reaches speaks xterm's language.
  next.TERM = 'xterm-256color'
  return next
}
