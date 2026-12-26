/**
 * A model that costs nothing and cannot wobble, on the four wires the agents speak: chat completions, Responses,
 * Anthropic Messages and Gemini. It answers the last `Reply with exactly <word>` any user message carries, as the
 * Router's tangle/canary-echo does, so a second turn without one is answered only when the first was sent along.
 */
import { createServer, type Server } from 'node:http'

export const SCRIPTED_MODEL = 'tangle/canary-echo'

export function scriptedModel(): Server {
  return createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const path = new URL(req.url ?? '/', 'http://model').pathname
    const json = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (req.method !== 'POST') return void json({ object: 'list', data: [{ id: SCRIPTED_MODEL, object: 'model', context_length: 1_000_000 }] })
    const body = JSON.parse(raw || '{}') as Record<string, any>
    const turns = [body.messages ?? body.input ?? body.contents ?? []].flat() as Array<{ role?: string }>
    const text = turns.filter((turn) => typeof turn === 'string' || turn.role === 'user')
      .flatMap((turn) => [...JSON.stringify(turn).matchAll(/reply with exactly ([\w-]+)/giu)]).at(-1)?.[1] ?? 'no instruction reached the model'
    const events = (frames: Array<Record<string, unknown> | string>) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(frames.map((frame) => `${typeof frame !== 'string' && frame.type ? `event: ${frame.type}\n` : ''}data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join(''))
    }
    if (path.endsWith('/chat/completions')) {
      const base = { id: 'scripted', created: 1, model: body.model }
      const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
      if (!body.stream) return void json({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] })
      const chunk = (delta: object, finish: string | null) => ({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })
      return void events([chunk({ role: 'assistant', content: text }, null), { ...chunk({}, 'stop'), usage }, '[DONE]'])
    }
    if (path.endsWith('/responses')) {
      const item = { type: 'message', role: 'assistant', id: 'msg_scripted', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      const response = { id: 'resp_scripted', object: 'response', created_at: 1, model: body.model, status: 'completed', output: [item],
        usage: { input_tokens: 3, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 4 } }
      if (!body.stream) return void json(response)
      const at = { item_id: item.id, output_index: 0, content_index: 0 }
      return void events([
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', ...at, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', ...at, delta: text },
        { type: 'response.output_text.done', ...at, text },
        { type: 'response.content_part.done', ...at, part: item.content[0] },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ].map((event, at) => ({ ...event, sequence_number: at })))
    }
    if (path.endsWith('/messages')) {
      const message = { id: 'msg_scripted', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } }
      if (!body.stream) return void json({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' })
      return void events([
        { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ])
    }
    const answer = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 } }
    if (path.endsWith(':streamGenerateContent')) return void events([answer])
    if (path.endsWith(':generateContent')) return void json(answer)
    json({ input_tokens: 3, totalTokens: 3 }) // the two wires' token counts
  })
}
