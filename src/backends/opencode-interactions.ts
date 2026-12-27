import { z } from 'zod'
import type { InteractionAnswerSpec, InteractionRequestMaterial } from '@tangle-network/agent-interface'
import { PLAN_DECISION_FIELD } from './claude-interactions.js'

type Form = Pick<InteractionRequestMaterial, 'kind' | 'title' | 'body' | 'answerSpec'>

const questionsSchema = z.array(z.object({
  header: z.string(),
  question: z.string().min(1),
  options: z.array(z.object({ label: z.string().min(1), description: z.string() })),
  multiple: z.boolean().optional(),
  custom: z.boolean().optional(),
})).nonempty()

/** OpenCode's question and plan_exit tools both publish question.asked. The tool call identifies a plan. */
export function opencodeQuestionForm(tool: string | undefined, value: unknown): Form | undefined {
  const result = questionsSchema.safeParse(value)
  if (!result.success) return undefined
  const questions = result.data
  const first = questions[0]
  if (!first) return undefined
  const body = questions.map(item => item.question).join('\n')
  if (tool === 'plan_exit') {
    const labels = first.options.map(option => option.label)
    if (questions.length !== 1 || !labels.includes('Yes') || !labels.includes('No')) return undefined
    return { kind: 'plan', title: 'Plan', body, answerSpec: { fields: [{
      type: 'select', name: PLAN_DECISION_FIELD, label: 'Decision', required: true,
      options: [{ value: 'approve', label: 'Approve the plan' }, { value: 'reject', label: 'Keep planning' }],
    }] } }
  }
  if (tool !== 'question') return undefined
  const fields: InteractionAnswerSpec['fields'] = []
  for (const [index, item] of questions.entries()) {
    const field = { name: `q${index + 1}`, label: item.question, required: true }
    if (item.options.length === 0) {
      if (item.custom === false) return undefined
      fields.push({ ...field, type: 'text' })
    } else {
      fields.push({ ...field, type: 'select', multi: item.multiple === true, allowCustom: item.custom !== false,
        options: item.options.map(option => ({ value: option.label, label: option.label, description: option.description })) })
    }
  }
  return { kind: 'question', title: first.header || 'Question', body, answerSpec: { fields } }
}

/** Native reply payload, in the order OpenCode asked. A declined question uses the reject endpoint. */
export function opencodeQuestionAnswers(form: Form | undefined, data: Record<string, unknown> | undefined): string[][] | undefined {
  if (!form || !data) return undefined
  if (form.kind === 'plan') {
    const decision = data[PLAN_DECISION_FIELD]
    const choice = Array.isArray(decision) ? decision[0] : decision
    return choice === 'approve' ? [['Yes']] : choice === 'reject' ? [['No']] : undefined
  }
  const answers: string[][] = []
  for (const field of form.answerSpec.fields) {
    const raw = data[field.name]
    const selected = Array.isArray(raw) ? raw : [raw]
    if (selected.length === 0 || !selected.every((item): item is string => typeof item === 'string' && item.length > 0)) return undefined
    answers.push(selected)
  }
  return answers
}

/** The shared driver's question event includes the native field definitions and originating tool. */
export function opencodeWireForm(payload: Record<string, unknown>): Form | undefined {
  return opencodeQuestionForm(typeof payload.questionTool === 'string' ? payload.questionTool : undefined, payload.questions)
}

/** Field names expected by this version of the shared driver's OpenCode response API. */
export function opencodeWireAnswer(payload: Record<string, unknown>, response: Record<string, unknown>) {
  const data = response.answers && typeof response.answers === 'object' ? response.answers as Record<string, unknown> : undefined
  const answers = opencodeQuestionAnswers(opencodeWireForm(payload), data)
  return answers && Object.fromEntries(answers.map((value, index) => [index === 0 ? 'answer' : `q${index + 1}`, value]))
}
