import { localBackends, type Config } from './config.js'
import { detectLocalSeats } from './local-seats.js'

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
