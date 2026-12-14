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
import type { StreamEvent } from '@tangle-network/agent-interface'
import { numberValue, recordValue, stringValue } from './json-values.js'

type ChildTaskEvent = Extract<StreamEvent, { type: 'child-task' }>
type ChildTaskStatus = ChildTaskEvent['status']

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

  /** The updates one item of the parent thread carries; empty when it names no sub-agent or changes nothing. */
  item(item: Record<string, unknown>, runner: string, boundedId: (candidate: string) => string): ChildTaskEvent[] {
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
        raw: { agentPath: path, model: stringValue(item.model) } }, runner, boundedId)
    }
    if (item.type !== 'collabAgentToolCall') return []
    const tool = stringValue(item.tool)
    const states = recordValue(item.agentsStates) ?? {}
    const out: ChildTaskEvent[] = []
    for (const child of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
      if (typeof child !== 'string' || !child) continue
      const state = recordValue(states[child])
      const native = stringValue(state?.status) ?? (tool === 'spawnAgent' ? 'pendingInit' : null)
      const status = native ? AGENT[native] : undefined
      if (!native || !status) continue
      out.push(...this.see(child, { status, native, at, source: `${id}:${child}:${native}`,
        title: tool === 'spawnAgent' ? stringValue(item.prompt)?.split('\n')[0] : undefined,
        raw: { tool, model: tool === 'spawnAgent' ? stringValue(item.model) : null, summary: stringValue(state?.message)?.slice(0, SUMMARY_LIMIT) },
      }, runner, boundedId))
    }
    return out
  }

  /** A turn boundary of a sub-agent's own thread. */
  turn(method: string, params: Record<string, unknown>, runner: string, boundedId: (candidate: string) => string): ChildTaskEvent[] {
    const child = stringValue(params.threadId)
    const turn = recordValue(params.turn)
    const turnId = stringValue(turn?.id)
    if (!child || !turnId || !this.tasks.has(child)) return []
    const native = method === 'turn/started' ? 'running' : stringValue(turn?.status)
    const status = method === 'turn/started' ? 'running' : native ? TURN[native] : undefined
    if (!native || !status) return []
    return this.see(child, { status, native, at: Date.now(), source: `${turnId}:${native}`, raw: {} }, runner, boundedId)
  }

  /** One sighting of a child: its first is `started`, a repeat of its status is nothing, and an ended child stays ended. */
  private see(child: string, seen: Seen, runner: string, boundedId: (candidate: string) => string): ChildTaskEvent[] {
    const out: ChildTaskEvent[] = []
    let task = this.tasks.get(child)
    const title = seen.title?.trim().slice(0, TITLE_LIMIT)
    const raw = Object.fromEntries(Object.entries(seen.raw).filter(([, value]) => value !== null && value !== undefined && value !== ''))
    const event = (status: ChildTaskStatus, known: Task): ChildTaskEvent => {
      const terminal = status === 'completed' || status === 'failed' || status === 'cancelled'
      return {
        type: 'child-task', childId: boundedId(child), status,
        ...(known.title ? { title: known.title } : {}),
        time: { started: known.started, updated: Math.max(seen.at, known.started), ...(terminal ? { ended: Math.max(seen.at, known.started) } : {}) },
        runner,
        ...(terminal && status !== 'completed' ? { terminalReason: seen.native } : {}),
        sourceEventId: boundedId(`${seen.source}:${status}`),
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
