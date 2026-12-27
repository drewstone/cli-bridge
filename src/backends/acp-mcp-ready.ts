import { EventEmitter, once } from 'node:events'
import { BackendError } from './types.js'

/** Grok can announce the session's MCP tools before or after it answers session/new or session/load. */
export class AcpMcpReady {
  private readonly early = new Set<string>()
  private readonly events = new EventEmitter()
  private readonly ended = new AbortController()
  private sessionId?: string

  constructor(private readonly method: string) {}

  observe(message: { method?: unknown; params?: unknown; id?: unknown }): void {
    if (message.id !== undefined || message.method !== this.method) return
    const id = (message.params as { sessionId?: unknown } | null)?.sessionId
    if (typeof id !== 'string' || !/^[\w.:-]{1,256}$/u.test(id)) return
    if (id === this.sessionId) this.events.emit('ready')
    else if (this.sessionId === undefined) {
      // Each connection opens one session. Bound notices received before its ID is known.
      if (this.early.size === 32 && !this.early.has(id)) this.early.delete(this.early.values().next().value!)
      this.early.add(id)
    }
  }

  end(): void { this.ended.abort() }

  async wait(sessionId: string, signal?: AbortSignal): Promise<void> {
    this.sessionId = sessionId
    const ready = this.early.has(sessionId)
    this.early.clear()
    if (ready && !signal?.aborted && !this.ended.signal.aborted) return
    const timeout = AbortSignal.timeout(30_000)
    const stop = AbortSignal.any([this.ended.signal, timeout, ...(signal ? [signal] : [])])
    try {
      await once(this.events, 'ready', { signal: stop })
    } catch (error) {
      if (signal?.aborted) throw new BackendError('ACP session MCP initialization was cancelled', 'aborted')
      if (this.ended.signal.aborted) throw new BackendError('ACP agent closed before session MCP initialization', 'upstream')
      // The native SDK proceeds at Grok's 30-second MCP startup limit. Earlier agents may never notify.
      if (timeout.aborted) return
      throw error
    }
  }
}
