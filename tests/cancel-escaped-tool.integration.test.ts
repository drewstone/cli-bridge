/**
 * Cancel through the bridge entry must stop a tool that left the process group.
 * The command is a setsid sleep. Killing the leader's process group leaves that
 * sleep alive; the cgroup or child subreaper the bridge created is what ends it.
 */

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { BackendRegistry } from '../src/backends/registry.js'
import type { Backend, ChatDelta, ChatRequest } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'
import { terminateSpawned } from '../src/executors/process-tree.js'
import { mountChatCompletions } from '../src/routes/chat-completions.js'
import { mountRuns } from '../src/routes/runs.js'
import { RunRegistry } from '../src/runs/registry.js'
import { SessionStore } from '../src/sessions/store.js'
import type { SessionRecord } from '../src/sessions/store.js'

const RUNS = 10

class EscapedSleepBackend implements Backend {
  constructor(private readonly pidFile: string) {}

  readonly name = 'tool'

  matches(model: string): boolean {
    return model === this.name || model.startsWith(`${this.name}/`)
  }

  async health() {
    return { name: this.name, state: 'ready' as const }
  }

  async *chat(
    _req: ChatRequest,
    _session: SessionRecord | null,
    signal: AbortSignal,
  ): AsyncIterable<ChatDelta> {
    const script = [
      '/usr/bin/setsid /bin/sh -c \'echo $$ > "$1"; exec /bin/sleep 120\' _ "$1" </dev/null &',
      'exec /bin/sleep 120',
    ].join('\n')
    let spawned
    try {
      spawned = await hostSpawner('/bin/sh', ['-c', script, 'tool', this.pidFile], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      appendFileSync(`${this.pidFile}.err`, error instanceof Error ? `${error.stack ?? error.message}\n` : String(error))
      throw error
    }
    spawned.child.stderr?.on('data', (chunk: Buffer) => {
      appendFileSync(`${this.pidFile}.err`, chunk)
    })
    const onAbort = (): void => {
      void terminateSpawned(spawned)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      yield { content: 'started\n' }
      await waitForAbort(signal)
      yield { finish_reason: 'stop' }
    } finally {
      signal.removeEventListener('abort', onAbort)
      await terminateSpawned(spawned)
      spawned.release()
    }
  }
}

describe.skipIf(process.platform !== 'linux')('cancel stops a tool that called setsid', () => {
  it(
    'kills the escaped sleep on every one of 10 bridge cancels',
    async () => {
      for (let run = 1; run <= RUNS; run += 1) {
        const dir = mkdtempSync(join(tmpdir(), 'cli-bridge-cancel-escaped-'))
        const pidFile = join(dir, 'escaped.pid')
        const sessions = new SessionStore(dir)
        const runs = new RunRegistry()
        const app = new Hono()
        mountChatCompletions(app, {
          registry: new BackendRegistry().register(new EscapedSleepBackend(pidFile)),
          sessions,
          runs,
        })
        mountRuns(app, { runs })
        const runId = `cancel-escaped-${run}`
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        let escaped = 0
        try {
          const response = await app.request('/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'tool/sleep',
              messages: [{ role: 'user', content: 'sleep' }],
              stream: true,
              run_id: runId,
            }),
          })
          expect(response.status, `run ${run} chat status ${response.status}`).toBe(200)
          reader = response.body?.getReader()
          await reader?.read()
          escaped = await waitForLivePid(pidFile)
          expect(processGroup(escaped), `run ${run} sleep did not leave the process group`).toBe(escaped)
          expect(trackedByBridge(escaped), `run ${run} sleep is outside the bridge cgroup and pid namespace`).toBe(true)
          expect(alive(escaped), `run ${run} sleep exited before cancel`).toBe(true)

          const cancel = await app.request(`/v1/runs/${runId}/cancel?wait_ms=8000`, {
            method: 'POST',
            body: '{}',
            headers: { 'content-type': 'application/json' },
          })
          const body = await cancel.json() as { cancelled?: boolean; run?: { status?: string } }
          expect(cancel.status, `run ${run} cancel ${cancel.status} ${JSON.stringify(body)}`).toBe(200)
          expect(body.cancelled, `run ${run} cancel body ${JSON.stringify(body)}`).toBe(true)
          expect(alive(escaped), `run ${run} setsid sleep ${escaped} survived cancel (state ${processState(escaped)})`).toBe(false)
        } finally {
          if (escaped > 0 && alive(escaped)) {
            try {
              process.kill(escaped, 'SIGKILL')
            } catch {
              // The assertion already records a survivor. This only clears the host.
            }
          }
          await reader?.cancel().catch(() => undefined)
          runs.clear()
          sessions.close()
          rmSync(dir, { recursive: true, force: true })
        }
      }
    },
    120_000,
  )
})

/**
 * Whether the process still runs. Cancel returns once the bridge's cgroup is empty, and a killed task leaves
 * the cgroup when it exits, before the parent it was reparented to reaps it. Signal 0 still finds that zombie,
 * so its state decides.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  return !['Z', 'X', undefined].includes(processState(pid))
}

function processState(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
  } catch {
    return undefined
  }
}

function trackedByBridge(pid: number): boolean {
  const cgroup = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
  if (cgroup.includes('cli-bridge-')) return true
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
  return ppid !== 1
}

function processGroup(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return Number(fields[2])
}

async function waitForLivePid(file: string): Promise<number> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const pid = Number(readFileSync(file, 'utf8').trim())
      if (Number.isInteger(pid) && pid > 1 && alive(pid)) return pid
    } catch {
      // The tool has not written its pid yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  let detail = ''
  try {
    detail = readFileSync(`${file}.err`, 'utf8').trim()
  } catch {
    // The tool wrote no stderr.
  }
  throw new Error(`escaped tool pid was not written to ${file}${detail ? `: ${detail}` : ''}`)
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}
