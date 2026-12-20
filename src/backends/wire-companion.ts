/**
 * A launch's companion (the registry row's `companion`, such as OpenClaw's Gateway, which `openclaw acp`
 * bridges to): started from the agent's binary before the agent, on a free loopback port with a token minted
 * for this launch, and stopped with the agent's session. Both processes get the port and token under the row's
 * `portEnv` and `tokenEnv`; the companion is ready once its port accepts a connection.
 */

import { randomBytes } from 'node:crypto'
import { connect, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import type { CompanionLaunch } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import type { SpawnOpts, SpawnResult, Spawner } from '../executors/types.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { BackendError } from './types.js'

/** Bound on a companion's start: OpenClaw's Gateway was measured near 16 s on 2026.11.5. */
const COMPANION_READY_MS = 120_000
const POLL_MS = 100

/** A loopback port no listener holds now. */
async function freeLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((listening, failed) => {
    server.once('error', failed)
    server.listen(0, '127.0.0.1', listening)
  })
  const address = server.address()
  await new Promise<void>((closed) => server.close(() => closed()))
  if (!address || typeof address === 'string') throw new Error('no loopback port was free for the companion')
  return address.port
}

function accepts(port: number): Promise<boolean> {
  return new Promise((answered) => {
    const socket = connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => { socket.destroy(); answered(true) })
    socket.once('error', () => { socket.destroy(); answered(false) })
  })
}

/** The port and token both processes read, under the row's names. */
export async function companionReach(companion: CompanionLaunch): Promise<Record<string, string>> {
  return { [companion.portEnv]: String(await freeLoopbackPort()), [companion.tokenEnv]: randomBytes(24).toString('base64url') }
}

/**
 * Start `companion` with `opts` (the agent's environment, including `reach`) and wait until its port accepts a
 * connection. A companion that exits first, does not listen in time or whose start is aborted is stopped and the
 * start fails; a ready one is the caller's to stop with the agent.
 */
export async function startCompanion(
  spawner: Spawner, bin: string, companion: CompanionLaunch, reach: Record<string, string>, opts: SpawnOpts, name: string,
  signal?: AbortSignal,
): Promise<SpawnResult> {
  const port = Number(reach[companion.portEnv])
  const spawned = await spawner(bin, [...companion.args], opts)
  // The agent's own spawn holds the session's place in the executor's bound (and parks it between turns).
  spawned.slot?.park()
  // Nothing reads its logs: drained, a full pipe cannot stall it.
  spawned.child.stdout?.resume()
  spawned.child.stderr?.resume()
  let ended = false
  spawned.child.once('exit', () => { ended = true })
  const what = `${name}'s companion \`${companion.args.join(' ')}\``
  try {
    const deadline = Date.now() + COMPANION_READY_MS
    for (;;) {
      if (signal?.aborted) throw new BackendError(`${what} start was cancelled`, 'aborted')
      if (ended) throw new BackendError(`${what} exited before it listened on 127.0.0.1:${port}`, 'upstream')
      if (await accepts(port)) return spawned
      if (Date.now() > deadline) throw new BackendError(`${what} did not listen on 127.0.0.1:${port} within ${COMPANION_READY_MS} ms`, 'upstream')
      await delay(POLL_MS)
    }
  } catch (error) {
    await terminateSpawned(spawned).finally(() => spawned.release())
    throw error
  }
}
