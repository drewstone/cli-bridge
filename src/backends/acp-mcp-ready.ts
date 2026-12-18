import { BackendError } from './types.js'

/** Bound on an agent's own MCP startup after its session opens. */
export const ACP_MCP_READY_MS = 30_000

/**
 * An agent that loads a session's MCP servers after answering `session/new` names the notification that
 * says they are loaded. Grok (`_x.ai/mcp_initialized`, measured on grok 1.0.92: `session/new` answered at
 * +312 ms, the server connected at +359 ms) otherwise takes a prompt sent at once without the tools, and
 * its model answers `Tool not found`. The latch records every session the notification names, so one that
 * arrives before `session/new`'s answer still counts.
 */
export class AcpMcpReady {
  private readonly ready = new Set<string>()
  private readonly waiters = new Map<string, () => void>()

  constructor(private readonly method: string, private readonly label: string) {}

  /** Feeds every agent message; only the readiness notification is kept. */
  observe(message: { method?: unknown; params?: unknown }): void {
    if (message.method !== this.method) return
    const sessionId = (message.params as { sessionId?: unknown } | undefined)?.sessionId
    if (typeof sessionId !== 'string') return
    this.ready.add(sessionId)
    this.waiters.get(sessionId)?.()
  }

  /** Resolves once the session's servers are loaded; a typed refusal past the bound. */
  async wait(sessionId: string, ms = ACP_MCP_READY_MS): Promise<void> {
    if (this.ready.has(sessionId)) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(sessionId)
        reject(new BackendError(`${this.label}: its MCP servers did not report ready (${this.method}) within ${ms} ms`, 'upstream'))
      }, ms)
      this.waiters.set(sessionId, () => {
        clearTimeout(timer)
        this.waiters.delete(sessionId)
        resolve()
      })
    })
  }
}
