/** Bind only the runner-issued identity of this PTY. No prompt, working tree or time window is a session ID. */
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  claudeCodeRefForFile,
  codexRefForFile,
  opencodeSessionsInStore,
  piRefForFile,
  type SessionRef,
} from '@tangle-network/harness-sessions'
import type { InteractiveRunner } from './launch.js'

export interface RecordIdentity {
  runner: InteractiveRunner
  cwd: string
  startedAtMs: number
  /** Supplied by the launch, never the Bridge session ID or a value from profile metadata. */
  nativeSessionId?: string
  env: NodeJS.ProcessEnv
}

/** A shared or redirected store may contain other sessions. Open only exact file names or rows. */
export async function locateRecord(input: RecordIdentity): Promise<SessionRef | null | 'ambiguous'> {
  const { runner, env, nativeSessionId: id } = input
  if (!id || /[/\\\0]/u.test(id)) return null
  const home = env.HOME || homedir()
  const cwd = await realpath(input.cwd).catch(() => input.cwd)
  const directory = (path: string): string => resolve(cwd, path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path)

  if (runner === 'opencode') {
    if (env.OPENCODE_DB === ':memory:') return null
    const data = join(directory(env.XDG_DATA_HOME || join(home, '.local', 'share')), 'opencode')
    const store = resolve(data, env.OPENCODE_DB || 'opencode.db')
    if (!(await exists(store))) return null
    const rows = await opencodeSessionsInStore(store, home, { nativeSessionId: id })
    return unique(rows)
  }
  if (runner === 'claude-code') {
    const projects = join(directory(env.CLAUDE_CONFIG_DIR || join(home, '.claude')), 'projects')
    const file = `${id}.jsonl`
    const direct = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'), file)
    if (await exists(direct)) return claudeCodeRefForFile(direct)
    // Claude may shorten the project directory. Still require the exact transcript name.
    const matches: SessionRef[] = []
    for (const project of await readdir(projects).catch(() => [] as string[])) {
      const path = join(projects, project, file)
      if (await exists(path)) matches.push(claudeCodeRefForFile(path))
    }
    return unique(matches)
  }
  if (runner === 'pi') {
    const agent = directory(env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'))
    const project = `--${cwd.replace(/^[/\\]/u, '').replace(/[/\\:]/gu, '-')}--`
    const sessions = env.PI_CODING_AGENT_SESSION_DIR ? directory(env.PI_CODING_AGENT_SESSION_DIR) : join(agent, 'sessions', project)
    return unique(await exactFiles(sessions, id, piRefForFile))
  }
  // A runner without a locator here has no record to bind; reading it as Codex would bind a stranger's file.
  if (runner !== 'codex') return null
  const root = join(directory(env.CODEX_HOME || join(home, '.codex')), 'sessions')
  const matches: SessionRef[] = []
  for (const day of new Set([localDay(input.startedAtMs), localDay(Date.now())])) {
    matches.push(...await exactFiles(join(root, day), id, codexRefForFile))
  }
  return unique(matches)
}

async function exactFiles(directory: string, id: string, identify: (path: string) => SessionRef): Promise<SessionRef[]> {
  const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
  return files.filter((file) => file.isFile() && file.name.endsWith(`${id}.jsonl`))
    .map((file) => identify(join(directory, file.name)))
    .filter((ref) => ref.nativeSessionId === id)
}

function unique(matches: SessionRef[]): SessionRef | null | 'ambiguous' {
  return matches.length > 1 ? 'ambiguous' : matches[0] ?? null
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isFile(), () => false)
}

function localDay(ms: number): string {
  const date = new Date(ms)
  const two = (value: number): string => String(value).padStart(2, '0')
  return join(String(date.getFullYear()), two(date.getMonth() + 1), two(date.getDate()))
}
