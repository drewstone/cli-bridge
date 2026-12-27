#!/usr/bin/env node
const { writeFileSync } = require('node:fs')
const { createInterface } = require('node:readline')

if (process.argv.includes('--version')) {
  console.log('fixture')
  process.exit(0)
}
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const answer = (id, result) => send({ type: 'response', id, result })
const note = notification => send({ type: 'notification', method: 'droid.session_notification', params: { notification } })
let pending
let next = 0
let autonomy
function ask(method, params) {
  return new Promise(resolve => {
    pending = resolve
    send({ type: 'request', id: String(++next), method, params })
  })
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { type, method, params, id, result } = JSON.parse(line)
  if (type === 'response') { pending(result); return }
  if (method === 'droid.initialize_session') {
    autonomy = params.autonomyLevel
    answer(id, { sessionId: 'fixture-session', settings: { autonomyLevel: autonomy } })
    return
  }
  if (method === 'droid.update_session_settings') autonomy = params.autonomyLevel ?? autonomy
  answer(id, {})
  if (method !== 'droid.add_user_message') return
  let text = 'Session settings did not request caller interactions'
  if (autonomy === 'off' && !process.argv.includes('--skip-permissions-unsafe')) {
    const options = [{ value: 'proceed_once' }, { value: 'cancel' }]
    const question = await ask('droid.ask_user', { questions: [{ index: 0, question: 'What should the note say?' }] })
    const plan = await ask('droid.request_permission', { options,
      toolUses: [{ confirmationType: 'exit_spec_mode', details: { plan: 'Save the note.' } }] })
    const permit = await ask('droid.request_permission', { options, toolUses: [{ toolUse: { name: 'Create' } }] })
    if (plan.selectedOption === 'proceed_once' && permit.selectedOption === 'proceed_once') {
      writeFileSync('note.txt', question.answers[0]?.answer || 'default note')
      text = 'Saved'
    } else text = 'Declined'
  }
  note({ type: 'assistant_text_delta', messageId: 'reply', blockIndex: 0, textDelta: text })
  note({ type: 'agent_turn_completed', reason: 'completed', turnId: 'turn' })
  note({ type: 'droid_working_state_changed', newState: 'idle' })
})
