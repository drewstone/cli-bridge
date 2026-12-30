/**
 * A `plan` interaction's answer, one form for every runner that plans: the caller's decision, and the feedback a
 * refusal hands the model. The shared wire drivers' own plan form has the decision alone.
 */
import type { InteractionAnswerSpec } from '@tangle-network/agent-interface'

export const PLAN_DECISION_FIELD = 'decision'
export const PLAN_FEEDBACK_FIELD = 'feedback'

export const PLAN_ANSWER_SPEC: InteractionAnswerSpec = {
  fields: [
    { type: 'select', name: PLAN_DECISION_FIELD, label: 'Decision', required: true,
      options: [{ value: 'approve', label: 'Approve the plan' }, { value: 'reject', label: 'Keep planning' }] },
    { type: 'text', name: PLAN_FEEDBACK_FIELD, label: 'What to change', multiline: true },
  ],
}

/** The caller's decision from the Bridge's native response: approved, or the feedback to keep planning with (empty when there is none). */
export function planDecision(response: Record<string, unknown>): { approved: boolean; feedback: string } {
  const data = response.answers !== null && typeof response.answers === 'object' ? response.answers as Record<string, unknown> : {}
  const decision = data[PLAN_DECISION_FIELD]
  const feedback = data[PLAN_FEEDBACK_FIELD] ?? response.feedback
  return {
    approved: (Array.isArray(decision) ? decision[0] : decision) === 'approve',
    feedback: typeof feedback === 'string' ? feedback.trim() : '',
  }
}
