import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localBackends, type Config } from './config.js'
import { hasCodexEnvAuth } from './backends/codex-auth.js'
import { backendHome } from './jail/auth-preserve.js'
import { detectLocalSeats } from './local-seats.js'

/**
 * How to sign `backend` in when its own status command says it is signed out, null when it holds a login, and undefined
 * when nothing here can tell. Only Claude Code and Codex have a cheap command whose no is final; a Codex that an API key,
 * the Router or a provider of its own configuration serves needs no Codex login.
 */
export async function readLogin(backend: string, options: { config: Config; cwd?: string; timeoutMs: number }): Promise<string | null | undefined> {
  if (backend !== 'claude-code' && backend !== 'codex') return undefined
  if (backend === 'codex' && (hasCodexEnvAuth(process.env) || process.env.CODEX_TANGLE_ROUTER_URL?.trim()
    || /^\s*model_provider\s*=/mu.test(await readFile(join(process.env.CODEX_HOME ?? join(backendHome(), '.codex'), 'config.toml'), 'utf8').catch(() => '')))) return undefined
  const [seat] = await detectLocalSeats({ ...options, timeoutMs: Math.min(Math.max(options.timeoutMs, 1), 30_000), harnesses: [backend] })
  if (seat?.status === 'signed_out') return `signed out; sign in with: ${seat.fix}`
  return seat?.status === 'authenticated' || seat?.status === 'configured' ? null : undefined
}

/**
 * The backends a Bridge serves when `BRIDGE_BACKENDS` names none: every local runner whose own login reads signed
 * in (or holds a configured credential), and `sandbox` when its API settings are present.
 *
 * A runner that is missing, signed out or unreadable is left out, so a first request cannot land on a backend that
 * would refuse it. With none at all the start is refused with the command that lists each runner's fix: a Bridge
 * that serves nothing would only answer 503. The login queries send no model turn.
 */
export async function signedInBackends(config: Config, cwd?: string): Promise<Set<string>> {
  const seats = await detectLocalSeats({ config, cwd })
  const backends = new Set<string>()
  for (const seat of seats) {
    if (seat.status !== 'authenticated' && seat.status !== 'configured') continue
    const backend = localBackends.find((candidate) => candidate.harness === seat.harness)
    if (backend) backends.add(backend.name)
  }
  if (config.sandboxApiUrl && config.sandboxApiKey) backends.add('sandbox')
  if (!backends.size) {
    const read = [...new Set(seats.map((seat) => `${seat.harness} ${seat.status}`))].join(', ')
    throw Object.assign(new Error(`no signed-in runner found (${read}); sign in to one or name backends in BRIDGE_BACKENDS`),
      { code: 'BRIDGE_NO_SIGNED_IN_RUNNER', fix: 'cli-bridge --seats' })
  }
  return backends
}
