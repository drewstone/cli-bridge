/**
 * Codex's question and plan, as the canonical interactions a caller answers. Measured on Codex 0.177.4:
 *
 * - In plan mode the model asks with `request_user_input`, which reaches the client as the server request
 *   `item/tool/requestUserInput` and takes `{ answers: { <question id>: { answers: [<label or text>] } } }`.
 *   Outside plan mode Codex refuses that tool; its non-blocking question is an ordinary agent message.
 * - A plan ends the planning turn as a `plan` item. Codex asks nothing about it: its own terminal offers
 *   "implement" or "keep planning" and sends the choice as the next user message. The Bridge holds the turn open
 *   on a request of its own, {@link CODEX_PLAN_REQUEST}, and does the same with the caller's answer.
 */

import type { InteractionAnswerSpec } from '@tangle-network/agent-interface'
import { CLAUDE_PLAN_ANSWER_SPEC, PLAN_DECISION_FIELD, PLAN_FEEDBACK_FIELD } from './claude-interactions.js'

export const CODEX_QUESTION_REQUEST = 'item/tool/requestUserInput'
/** Bridge-made request for a decision on a finished plan; Codex never sends this method. */
export const CODEX_PLAN_REQUEST = 'cli-bridge/plan/requestDecision'
/** What Codex's own terminal sends when the user approves a plan. */
export const CODEX_IMPLEMENT_PLAN = 'Implement the plan.'
/** The decision and feedback fields are the ones a Claude plan uses, so a caller answers both runners alike. */
export const CODEX_PLAN_ANSWER_SPEC: InteractionAnswerSpec = CLAUDE_PLAN_ANSWER_SPEC
const MAX_LABEL = 1_000

interface CodexQuestion { id: string; header?: string; question: string; other: boolean; options: { label: string; description?: string }[] }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The questions of one request, or null when one is malformed or asks for a secret, which the Bridge does not carry. */
export function codexQuestions(params: Record<string, unknown>): CodexQuestion[] | null {
  const questions = Array.isArray(params.questions) ? params.questions.map(record) : []
  const parsed = questions.flatMap((item): CodexQuestion[] => {
    const id = typeof item?.id === 'string' ? item.id : ''
    const question = typeof item?.question === 'string' ? item.question.trim() : ''
    if (!id || !question || item?.isSecret === true) return []
    const options = (Array.isArray(item?.options) ? item.options.map(record) : []).flatMap((option) => {
      const label = typeof option?.label === 'string' ? option.label.trim() : ''
      return label ? [{ label, ...(typeof option?.description === 'string' && option.description ? { description: option.description } : {}) }] : []
    })
    return [{ id, ...(typeof item?.header === 'string' && item.header ? { header: item.header } : {}), question, other: item?.isOther === true, options }]
  })
  return parsed.length > 0 && parsed.length === questions.length ? parsed : null
}

/** One field per question, named `q1`, `q2`, ... in Codex's order: a select when Codex offers options, else free text. */
export function codexQuestionAnswerSpec(questions: readonly CodexQuestion[]): InteractionAnswerSpec {
  return {
    fields: questions.map((question, index) => question.options.length === 0
      ? { type: 'text' as const, name: `q${index + 1}`, label: question.question.slice(0, MAX_LABEL), required: true }
      : {
          type: 'select' as const,
          name: `q${index + 1}`,
          label: question.question.slice(0, MAX_LABEL),
          required: true,
          allowCustom: question.other,
          options: question.options.map((option) => ({
            value: option.label.slice(0, 256),
            label: option.label.slice(0, MAX_LABEL),
            ...(option.description ? { description: option.description.slice(0, MAX_LABEL) } : {}),
          })),
        }),
  }
}

/** The answer Codex reads. A declined or unanswered question has no entry, which Codex hands the model as no answer. */
export function codexQuestionAnswer(params: Record<string, unknown>, response: Record<string, unknown>): Record<string, unknown> {
  const data = record(response.answers)
  const answers: Record<string, { answers: string[] }> = {}
  for (const [index, question] of (data ? codexQuestions(params) ?? [] : []).entries()) {
    const value = data?.[`q${index + 1}`]
    const chosen = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    if (chosen.length > 0) answers[question.id] = { answers: chosen }
  }
  return { answers }
}

/** The caller's decision on a plan: approved, or the feedback to keep planning with (empty when there is none). */
export function codexPlanDecision(response: Record<string, unknown>): { approved: boolean; feedback: string } {
  const data = record(response.answers)
  const decision = data?.[PLAN_DECISION_FIELD]
  const feedback = data?.[PLAN_FEEDBACK_FIELD] ?? response.feedback
  return {
    approved: (Array.isArray(decision) ? decision[0] : decision) === 'approve',
    feedback: typeof feedback === 'string' ? feedback.trim() : '',
  }
}
