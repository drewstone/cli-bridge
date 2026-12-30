/**
 * Codex's question and plan, as the canonical interactions a caller answers. Measured on Codex 0.177.4:
 *
 * - In plan mode the model asks with `request_user_input`, which reaches the client as the server request
 *   `item/tool/requestUserInput` and takes `{ answers: { <question id>: { answers: [<label or text>] } } }`.
 *   Outside plan mode Codex refuses that tool; its non-blocking question is an ordinary agent message.
 * - A plan ends the planning turn as a `plan` item. Codex asks nothing about it: its own terminal offers
 *   "implement" or "keep planning" and sends the choice as the next user message. The Bridge holds the turn open
 *   on a plan interaction of its own and does the same with the caller's answer.
 */

import type { InteractionAnswerSpec } from '@tangle-network/agent-interface'

/** What Codex's own terminal sends when the user approves a plan. */
export const CODEX_IMPLEMENT_PLAN = 'Implement the plan.'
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

/** The questions as the canonical form a caller answers, or null when the Bridge cannot publish them. */
export function codexQuestionForm(params: Record<string, unknown>): Record<string, unknown> | null {
  const questions = codexQuestions(params)
  return questions && {
    kind: 'question',
    title: (questions[0]?.header ?? 'Question').slice(0, 120),
    body: questions.map((item) => item.question).join('\n').slice(0, 4_000),
    answerSpec: codexQuestionAnswerSpec(questions),
  }
}

/** One answer per question in Codex's order, as its driver takes them; an empty one hands the model no answer. */
export function codexQuestionAnswers(params: Record<string, unknown>, data: Record<string, unknown>): string[] {
  return (codexQuestions(params) ?? []).map((_, index) => {
    const value = data[`q${index + 1}`]
    const chosen: unknown = Array.isArray(value) ? value[0] : value
    return typeof chosen === 'string' ? chosen.trim() : ''
  })
}
