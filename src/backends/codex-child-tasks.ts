/**
 * Codex's sub-agents as canonical `child-task` events.
 *
 * Codex (measured on 0.177.4) gives each sub-agent a thread of its own and reports it on the parent thread in one
 * of two shapes, by the tool family the model was offered:
 *
 * - a `subAgentActivity` item per change (`started`, `interacted`, `interrupted`, `completed`), naming the child's
 *   thread and its path under the parent, such as `/root/review`;
 * - a `collabAgentToolCall` item per tool call (`spawnAgent`, `wait`, `sendInput`, `closeAgent`, ...), whose
 *   `receiverThreadIds` and `agentsStates` name each child and its status.
 *
 * The child's own thread reports on the same connection. Its turn boundaries are the child's life when the parent
 * never waits for it. A sub-agent can outlive the turn that started it, so this state belongs to the native session.
 */
import { numberValue, recordValue, stringValue } from '../sessions/retained/json-values.js'
import type { ChildTaskStatus, ChildTaskUpdate } from './claude-child-tasks.js'

const TITLE_LIMIT = 300
const SUMMARY_LIMIT = 2000
const ACTIVITY: Readonly<Record<string, ChildTaskStatus>> = {
  started: 'started', interacted: 'running', interrupted: 'cancelled', completed: 'completed',
}
const AGENT: Readonly<Record<string, ChildTaskStatus>> = {
  pendingInit: 'started', running: 'running', completed: 'completed', errored: 'failed', interrupted: 'cancelled', shutdown: 'cancelled',
}
const TURN: Readonly<Record<string, ChildTaskStatus>> = { completed: 'completed', failed: 'failed', interrupted: 'cancelled' }

interface Task { started: number; status: ChildTaskStatus; title?: string }
interface Seen { status: ChildTaskStatus; native: string; at: number; source: string; title?: string | undefined; raw: Record<string, unknown> }

export class CodexChildTasks {
  private readonly tasks = new Map<string, Task>()

  get running(): boolean { return [...this.tasks.values()].some(({ status }) => status === 'started' || status === 'running') }

  /** Read one notification: an item of the parent thread, or a turn boundary of a child's own. */
  read(method: string, params: Record<string, unknown>, parentThreadId: string): ChildTaskUpdate[] {
    const ofParent = params.threadId === undefined || params.threadId === parentThreadId
    if (method === 'item/started' || method === 'item/completed') return ofParent ? this.item(recordValue(params.item) ?? {}) : []
    return !ofParent && (method === 'turn/started' || method === 'turn/completed') ? this.turn(method, params) : []
  }

  /** The updates one item of the parent thread carries; empty when it names no sub-agent or changes nothing. */
  private item(item: Record<string, unknown>): ChildTaskUpdate[] {
    const id = stringValue(item.id)
    if (!id) return []
    const at = numberValue(item.completedAtMs) ?? numberValue(item.startedAtMs) ?? Date.now()
    if (item.type === 'subAgentActivity') {
      const child = stringValue(item.agentThreadId)
      const kind = stringValue(item.kind)
      const status = kind ? ACTIVITY[kind] : undefined
      if (!child || !kind || !status) return []
      const path = stringValue(item.agentPath)
      return this.see(child, { status, native: kind, at, source: `${id}:${kind}`, title: path?.split('/').filter(Boolean).at(-1),
        raw: { agentPath: path, model: stringValue(item.model) } })
    }
    if (item.type !== 'collabAgentToolCall') return []
    const tool = stringValue(item.tool)
    const states = recordValue(item.agentsStates) ?? {}
    const out: ChildTaskUpdate[] = []
    for (const child of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
      if (typeof child !== 'string' || !child) continue
      const state = recordValue(states[child])
      const native = stringValue(state?.status) ?? (tool === 'spawnAgent' ? 'pendingInit' : null)
      const status = native ? AGENT[native] : undefined
      if (!native || !status) continue
      out.push(...this.see(child, { status, native, at, source: `${id}:${child}:${native}`,
        title: tool === 'spawnAgent' ? stringValue(item.prompt)?.split('\n')[0] : undefined,
        raw: { tool, model: tool === 'spawnAgent' ? stringValue(item.model) : null, summary: stringValue(state?.message)?.slice(0, SUMMARY_LIMIT) },
      }))
    }
    return out
  }

  /** A turn boundary of a sub-agent's own thread. */
  private turn(method: string, params: Record<string, unknown>): ChildTaskUpdate[] {
    const child = stringValue(params.threadId)
    const turn = recordValue(params.turn)
    const turnId = stringValue(turn?.id)
    if (!child || !turnId || !this.tasks.has(child)) return []
    const native = method === 'turn/started' ? 'running' : stringValue(turn?.status)
    const status = method === 'turn/started' ? 'running' : native ? TURN[native] : undefined
    if (!native || !status) return []
    return this.see(child, { status, native, at: Date.now(), source: `${turnId}:${native}`, raw: {} })
  }

  /** One sighting of a child: its first is `started`, a repeat of its status is nothing, and an ended child stays ended. */
  private see(child: string, seen: Seen): ChildTaskUpdate[] {
    const out: ChildTaskUpdate[] = []
    let task = this.tasks.get(child)
    const title = seen.title?.trim().slice(0, TITLE_LIMIT)
    const raw = Object.fromEntries(Object.entries(seen.raw).filter(([, value]) => value !== null && value !== undefined && value !== ''))
    const event = (status: ChildTaskStatus, known: Task): ChildTaskUpdate => {
      const terminal = status === 'completed' || status === 'failed' || status === 'cancelled'
      return {
        type: 'child-task', childId: child, status,
        ...(known.title ? { title: known.title } : {}),
        time: { started: known.started, updated: Math.max(seen.at, known.started), ...(terminal ? { ended: Math.max(seen.at, known.started) } : {}) },
        ...(terminal && status !== 'completed' ? { terminalReason: seen.native } : {}),
        sourceEventId: `${seen.source}:${status}`,
        ...(Object.keys(raw).length > 0 ? { raw } : {}),
      }
    }
    if (!task) {
      this.tasks.set(child, task = { started: seen.at, status: 'started', ...(title ? { title } : {}) })
      out.push(event('started', task))
    }
    const ended = task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
    if (ended || seen.status === task.status || seen.status === 'started') return out
    task.status = seen.status
    out.push(event(seen.status, task))
    return out
  }
}
