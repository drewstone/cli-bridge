/**
 * Claude Code's subagents as canonical `child-task` events.
 *
 * Claude Code (measured on 2.1.346) reports each subagent with `system` lines that all carry the task's stable
 * `task_id`: `task_started`, `task_progress`, `task_updated` and `task_notification`. The child's own messages
 * arrive as `assistant` and `user` lines whose `parent_tool_use_id` names the Agent tool call that started it.
 * A background task can end in a later turn than the one that started it, so this state belongs to the native
 * session and outlives a turn.
 */
import type { StreamEvent } from '@tangle-network/agent-interface'
import { numberValue, recordValue, stringValue } from './json-values.js'

type ChildTaskEvent = Extract<StreamEvent, { type: 'child-task' }>
type ChildTaskStatus = ChildTaskEvent['status']

const TITLE_LIMIT = 300
const SUMMARY_LIMIT = 2000
/** Claude's task status words. One it does not use here stays a raw line. */
const STATUS: Readonly<Record<string, ChildTaskStatus>> = {
  pending: 'running', running: 'running', completed: 'completed', failed: 'failed',
  killed: 'cancelled', stopped: 'cancelled', cancelled: 'cancelled',
}

interface Task { started: number; title?: string; parent?: string }

export class ClaudeChildTasks {
  private readonly tasks = new Map<string, Task>()
  /** Agent tool call id to the task it started. */
  private readonly byToolCall = new Map<string, string>()
  /** A child's tool call id to the tool call id of the task that made it: a nested task's parent. */
  private readonly callers = new Map<string, string>()

  /**
   * True for an `assistant` or `user` line a subagent wrote. Such a line is the child's own transcript and must
   * not become a part of the run's message; the caller keeps it as a raw line.
   */
  ownsMessage(event: Record<string, unknown>): boolean {
    const parent = stringValue(event.parent_tool_use_id)
    if (!parent || !this.byToolCall.has(parent)) return false
    const content = recordValue(event.message)?.content
    for (const item of event.type === 'assistant' && Array.isArray(content) ? content : []) {
      const id = recordValue(item)?.type === 'tool_use' ? stringValue(recordValue(item)?.id) : null
      if (id) this.callers.set(id, parent)
    }
    return true
  }

  /** A `system` task line as its canonical update, or null when it is not a subagent's lifecycle line. */
  update(event: Record<string, unknown>, runner: string, boundedId: (candidate: string) => string): ChildTaskEvent | null {
    const subtype = stringValue(event.subtype)
    const taskId = stringValue(event.task_id)
    const sourceEventId = stringValue(event.uuid)
    if (!subtype?.startsWith('task_') || !taskId || !sourceEventId) return null
    const written = Date.parse(stringValue(event.written_at) ?? '')
    const now = Number.isFinite(written) ? written : Date.now()
    const toolCall = stringValue(event.tool_use_id)
    if (subtype === 'task_started') {
      // A background shell is a task to Claude too; only an agent is a child task.
      const taskType = stringValue(event.task_type)
      if (taskType && !taskType.endsWith('agent')) return null
      const caller = toolCall ? this.callers.get(toolCall) : undefined
      const parent = caller ? this.byToolCall.get(caller) : undefined
      const title = stringValue(event.description)?.slice(0, TITLE_LIMIT)
      this.tasks.set(taskId, { started: now, ...(title ? { title } : {}), ...(parent ? { parent } : {}) })
      if (toolCall) this.byToolCall.set(toolCall, taskId)
    }
    const task = this.tasks.get(taskId)
    if (!task) return null
    const patch = recordValue(event.patch)
    const native = subtype === 'task_updated' ? stringValue(patch?.status) : stringValue(event.status)
    const status: ChildTaskStatus | undefined = subtype === 'task_started' ? 'started'
      : subtype === 'task_progress' ? 'running' : native ? STATUS[native] : undefined
    if (!status) return null
    const terminal = status === 'completed' || status === 'failed' || status === 'cancelled'
    const usage = recordValue(event.usage)
    const raw = Object.fromEntries(Object.entries({
      subagentType: stringValue(event.subagent_type), taskType: stringValue(event.task_type),
      background: typeof event.is_backgrounded === 'boolean' ? event.is_backgrounded : null,
      depth: numberValue(event.spawn_depth), toolCallId: toolCall,
      activity: subtype === 'task_progress' ? stringValue(event.description)?.slice(0, TITLE_LIMIT) : null,
      lastTool: stringValue(event.last_tool_name),
      totalTokens: numberValue(usage?.total_tokens), toolUses: numberValue(usage?.tool_uses), durationMs: numberValue(usage?.duration_ms),
      summary: stringValue(event.summary)?.slice(0, SUMMARY_LIMIT),
    }).filter(([, value]) => value !== null && value !== undefined))
    const ended = terminal ? Math.max(numberValue(patch?.end_time) ?? now, task.started) : undefined
    // The notification is Claude's last line for a task; nothing after it needs the entry.
    if (subtype === 'task_notification' && terminal) this.tasks.delete(taskId)
    return {
      type: 'child-task', childId: boundedId(taskId), status,
      ...(task.parent ? { parentChildId: boundedId(task.parent) } : {}),
      ...(task.title ? { title: task.title } : {}),
      time: { started: task.started, updated: Math.max(now, task.started), ...(ended === undefined ? {} : { ended }) },
      runner,
      ...(terminal && native && status !== 'completed' ? { terminalReason: native } : {}),
      sourceEventId: boundedId(sourceEventId),
      ...(Object.keys(raw).length > 0 ? { raw } : {}),
    }
  }
}
