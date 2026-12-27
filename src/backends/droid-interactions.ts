import { permissionAnswerSpec, type InteractionAnswerSpec, type InteractionRequestMaterial } from '@tangle-network/agent-interface'

type Form = Pick<InteractionRequestMaterial, 'kind' | 'title' | 'body' | 'answerSpec'>
type Fields = Record<string, unknown>

export interface DroidDialog {
  form: Form
  reply(response: Fields): Fields
}

function record(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(record).filter((item): item is Fields => item !== undefined) : []
}

function questionDialog(params: Fields): DroidDialog | undefined {
  const questions = records(params.questions)
  if (!Array.isArray(params.questions) || !questions.length || questions.length !== params.questions.length) return
  const fields: InteractionAnswerSpec['fields'] = []
  for (const [at, item] of questions.entries()) {
    if (typeof item.question !== 'string' || !item.question.trim() || item.isSecret === true) return
    const field = { name: `q${at + 1}`, label: item.question.slice(0, 1_000), required: true }
    const options = (Array.isArray(item.options) ? item.options : []).flatMap(entry => {
      const choice = record(entry)
      const label = typeof entry === 'string' ? entry : choice?.label
      return typeof label === 'string' && label ? [{ value: label, label,
        ...(typeof choice?.description === 'string' ? { description: choice.description } : {}) }] : []
    })
    fields.push(options.length ? { ...field, type: 'select', options, allowCustom: true, multi: item.multiSelect === true }
      : { ...field, type: 'text' })
  }
  return {
    form: { kind: 'question', title: 'Droid question', answerSpec: { fields } },
    reply(response) {
      const data = record(response.answers)
      if (!data) return { cancelled: true, answers: [] }
      const answers = []
      for (const [at, item] of questions.entries()) {
        const answer = data[fields[at]!.name]
        const text = Array.isArray(answer) ? answer.join(', ') : answer
        if (typeof text !== 'string' || !text.trim()) return { cancelled: true, answers: [] }
        answers.push({ index: typeof item.index === 'number' ? item.index : at, question: item.question, answer: text })
      }
      return { answers }
    },
  }
}

/** A server request on Droid's stream-jsonrpc wire. Opening a question confirms only the following ask_user. */
export function droidRequest(method: unknown, params: Fields): DroidDialog | { result: Fields } | undefined {
  if (method === 'droid.ask_user') return questionDialog(params) ?? { result: { cancelled: true, answers: [] } }
  if (method === 'droid.pick_options') return { result: { cancelled: true, selectedIds: [] } }
  if (method !== 'droid.request_permission') return
  const once = records(params.options).some(option => option.value === 'proceed_once')
  const uses = records(params.toolUses)
  const allKnown = uses.length > 0 && Array.isArray(params.toolUses) && uses.length === params.toolUses.length
  if (allKnown && uses.every(use => use.confirmationType === 'ask_user')) {
    return { result: { selectedOption: once ? 'proceed_once' : 'cancel' } }
  }
  const plan = allKnown && uses.every(use => use.confirmationType === 'exit_spec_mode')
  const kind = plan ? 'plan' : 'permission'
  const body = plan ? uses.map(use => record(use.details)?.plan).filter(value => typeof value === 'string').join('\n')
    : JSON.stringify(params.toolUses ?? []).slice(0, 4_000)
  return {
    form: {
      kind, title: plan ? 'Droid plan' : 'Droid tool permission', ...(body ? { body: body.slice(0, 16_000) } : {}),
      answerSpec: plan ? { fields: [{ type: 'select', name: 'decision', label: 'Decision', required: true,
        options: [{ value: 'approve', label: 'Approve' }, { value: 'reject', label: 'Reject' }] }] }
        : permissionAnswerSpec({ allowFeedback: false }),
    },
    reply(response) {
      const decision = record(response.answers)?.decision
      const allow = plan ? (Array.isArray(decision) ? decision[0] : decision) === 'approve' : response.value === 'allow_once'
      return { selectedOption: once && allow ? 'proceed_once' : 'cancel' }
    },
  }
}
