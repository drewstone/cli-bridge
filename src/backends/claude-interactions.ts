/**
 * Claude Code's two interactive tools, as the canonical interactions a caller answers.
 *
 * Claude asks the permission prompt tool before it runs `AskUserQuestion` or `ExitPlanMode`, exactly as it does
 * for any other tool, and reads the user's answer from the tool input the prompt returns. Measured on Claude
 * Code 2.1.346: an `allow` whose `updatedInput.answers` maps each question's text to the chosen label makes the
 * tool report "Your questions have been answered"; an `allow` on `ExitPlanMode` leaves plan mode and a `deny`
 * keeps it, with the message handed to the model as the user's feedback.
 */

import type { InteractionAnswerSpec } from '@tangle-network/agent-interface'

export const CLAUDE_QUESTION_TOOL = 'AskUserQuestion'
export const CLAUDE_PLAN_TOOL = 'ExitPlanMode'
/** Field names of a `plan` interaction's answer. */
export const PLAN_DECISION_FIELD = 'decision'
export const PLAN_FEEDBACK_FIELD = 'feedback'
const MAX_LABEL = 1_000

interface ClaudeQuestion { question: string; header?: string; options: { label: string; description?: string }[]; multiSelect: boolean }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The questions of one `AskUserQuestion` call, or null when the input is not the shape Claude Code documents. */
export function claudeQuestions(input: Record<string, unknown> | undefined): ClaudeQuestion[] | null {
  const questions = Array.isArray(input?.questions) ? input.questions.map(record) : []
  const parsed = questions.flatMap((item): ClaudeQuestion[] => {
    const question = typeof item?.question === 'string' ? item.question.trim() : ''
    const options = (Array.isArray(item?.options) ? item.options.map(record) : []).flatMap((option) => {
      const label = typeof option?.label === 'string' ? option.label.trim() : ''
      return label ? [{ label, ...(typeof option?.description === 'string' && option.description ? { description: option.description } : {}) }] : []
    })
    if (!question || options.length === 0) return []
    return [{ question, ...(typeof item?.header === 'string' && item.header ? { header: item.header } : {}), options, multiSelect: item?.multiSelect === true }]
  })
  return parsed.length > 0 && parsed.length === questions.length ? parsed : null
}

/** One select field per question, named `q1`, `q2`, ... in Claude's order; a write-in is Claude's own "Other". */
export function claudeQuestionAnswerSpec(questions: readonly ClaudeQuestion[]): InteractionAnswerSpec {
  return {
    fields: questions.map((question, index) => ({
      type: 'select' as const,
      name: `q${index + 1}`,
      label: question.question.slice(0, MAX_LABEL),
      required: true,
      multi: question.multiSelect,
      allowCustom: true,
      options: question.options.map((option) => ({
        value: option.label.slice(0, 256),
        label: option.label.slice(0, MAX_LABEL),
        ...(option.description ? { description: option.description.slice(0, MAX_LABEL) } : {}),
      })),
    })),
  }
}

/** The `answers` object Claude reads: each question's text to its chosen label, several joined as Claude's own UI joins them. */
export function claudeQuestionAnswers(input: Record<string, unknown>, data: Record<string, unknown>): Record<string, string> | null {
  const questions = claudeQuestions(input)
  if (!questions) return null
  const answers: Record<string, string> = {}
  for (const [index, question] of questions.entries()) {
    const value = data[`q${index + 1}`]
    const chosen = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    if (chosen.length === 0) return null
    answers[question.question] = chosen.join(', ')
  }
  return answers
}

/** Approve or reject, with the reason a rejection hands back to the model. */
export const CLAUDE_PLAN_ANSWER_SPEC: InteractionAnswerSpec = {
  fields: [
    { type: 'select', name: PLAN_DECISION_FIELD, label: 'Decision', required: true,
      options: [{ value: 'approve', label: 'Approve the plan' }, { value: 'reject', label: 'Keep planning' }] },
    { type: 'text', name: PLAN_FEEDBACK_FIELD, label: 'What to change', multiline: true },
  ],
}

/**
 * The permission decision Claude reads for one answered prompt. `response` is what the retained service derived
 * from the caller's answer: `{ value: 'allow_once' }` for a permission, `{ answers }` for a question or a plan,
 * `{ cancelled: true, feedback? }` when the caller declined.
 */
export function claudePermissionDecision(
  pending: { tool: string; input: Record<string, unknown> },
  response: Record<string, unknown>,
): Record<string, unknown> {
  const data = record(response.answers)
  const feedback = typeof (data?.[PLAN_FEEDBACK_FIELD] ?? response.feedback) === 'string'
    ? String(data?.[PLAN_FEEDBACK_FIELD] ?? response.feedback).trim() : ''
  if (pending.tool === CLAUDE_QUESTION_TOOL) {
    const answers = data ? claudeQuestionAnswers(pending.input, data) : null
    return answers
      ? { behavior: 'allow', updatedInput: { ...pending.input, answers } }
      : { behavior: 'deny', message: 'The user declined to answer.' }
  }
  if (pending.tool === CLAUDE_PLAN_TOOL) {
    const decision = data?.[PLAN_DECISION_FIELD]
    return (Array.isArray(decision) ? decision[0] : decision) === 'approve'
      ? { behavior: 'allow', updatedInput: pending.input }
      : { behavior: 'deny', message: feedback || 'The user did not approve this plan. Keep planning, and ask before changing anything.' }
  }
  return response.value === 'allow_once'
    ? { behavior: 'allow', updatedInput: pending.input }
    : { behavior: 'deny', message: 'permission denied' }
}
