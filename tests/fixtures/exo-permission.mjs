#!/usr/bin/env node
// A loopback Exo service with one canned tool. A native approval response and a turn end can arrive before the HTTP acknowledgement.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [command, definitionFile] = process.argv.slice(2)
if (command === 'vault' || command === '--help') process.exit(0)
if (command !== 'run') process.exit(2)
const definition = readFileSync(definitionFile, 'utf8')
const ask = /^permission_policy:\n  type: always_ask$/m.test(definition)
const agent = randomUUID(), thread = randomUUID(), session = randomUUID()
const watchers = new Set(), history = []
let pending
function emit(turn, data, sessionId = session) {
  const event = { id: randomUUID(), thread_id: thread, turn_id: turn, session_id: sessionId, data }
  history.push(event)
  for (const watcher of watchers) watcher.write('event: exo_event\ndata: ' + JSON.stringify(event) + '\n\n')
}
const text = (turn, content) => emit(turn, { type: 'messages', messages: [{ role: 'assistant', content }] })
const finish = (turn) => emit(turn, { type: 'turn_ended' })
function start(turn, prompt) {
  const call = 'echo-call', request = { function_name: 'echo', arguments: { text: 'canned' } }
  if (prompt === 'empty') {
    emit(turn, { type: 'messages', messages: [], usage: { prompt_tokens: 3, completion_tokens: 1 } })
    return finish(turn)
  }
  if (prompt === 'incomplete') {
    text(turn, 'Starting the tool.')
    emit(turn, { type: 'tool_requested', tool_call_id: call, request })
    return finish(turn)
  }
  emit(turn, { type: 'tool_requested', tool_call_id: call, request })
  if (ask || prompt === 'ask') {
    pending = { turn, approval: randomUUID(), call }
    emit(turn, { type: 'custom', event_type: 'agent_runtime.approval_requested', payload: { approval_id: pending.approval, request } })
    if (prompt === 'unanswered') finish(turn)
  } else {
    emit(turn, { type: 'tool_result', tool_call_id: call, result: { content: [{ type: 'text', text: 'canned' }] } })
    text(turn, 'canned')
    finish(turn)
  }
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname.replace(/^\/exo\//u, '')
  const base = 'agent/' + agent + '/thread'
  const json = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
  let body = ''
  for await (const chunk of req) body += chunk
  if (path === 'agent') return json(200, { agents: [{ id: agent }] })
  if (path === base || path === base + '/' + thread) return json(200, { thread: { id: thread } })
  const route = path.replace(base + '/' + thread + '/', '')
  if (route === 'event/watch') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    const cursor = history.findIndex((event) => event.id === url.searchParams.get('after'))
    for (const event of history.slice(cursor + 1)) res.write('event: exo_event\ndata: ' + JSON.stringify(event) + '\n\n')
    watchers.add(res)
    res.on('close', () => watchers.delete(res))
    return
  }
  if (route === 'turn') {
    const turn = randomUUID()
    json(202, { turn: { id: turn, session_id: session } })
    start(turn, JSON.parse(body).input.content)
    return
  }
  if (route.endsWith('/approval-response')) {
    const answer = JSON.parse(body)
    if (!pending || route !== 'turn/' + pending.turn + '/approval-response' || answer.session_id !== session ||
        answer.approval_id !== pending.approval || answer.allow_for_tool !== false) return json(409, { error: 'no matching ask' })
    const { turn, call } = pending
    pending = undefined
    emit(turn, { type: 'custom', event_type: 'agent_runtime.approval_response', payload: { approval_id: answer.approval_id, approved: answer.approved } })
    emit(turn, { type: 'tool_result', tool_call_id: call, result: answer.approved ? 'canned' : { ok: false, error: 'denied' } })
    text(turn, answer.approved ? 'canned' : 'denied')
    finish(turn)
    return setTimeout(() => json(200, { event_id: history.at(-1).id }), 25)
  }
  if (route.endsWith('/cancel')) return json(200, { canceled_active_turn: true })
  return json(404, { error: 'unknown route' })
})
server.listen(0, '127.0.0.1', () => console.log('listening: http://127.0.0.1:' + server.address().port + '/exo'))
