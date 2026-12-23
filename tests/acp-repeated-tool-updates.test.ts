/**
 * An ACP agent may repeat `in_progress` for every fragment of a tool call's input. On 2026-12-23 one 27 KB Kimi write sent
 * about 6,500 of them, and Braid showed the finished turn 5 minutes late. No provider is spawned: the session replays frames.
 */
import type { StreamEvent } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'
import { ACP_TURN_SETTLED, AcpNativeSession } from '../src/backends/acp-native-session.js'
import type { Run } from '../src/runs/registry.js'
import { canonicalTurn, type NativeTurnInput } from '../src/sessions/retained/native-turn.js'

const update = (fields: Record<string, unknown>) => ({ type: 'session/update', update: { toolCallId: 'call-1', ...fields } })

async function toolStates(frames: Record<string, unknown>[]) {
  const input = {
    native: Object.create(AcpNativeSession.prototype, { turn: { value: async function* () { yield* frames } } }) as AcpNativeSession,
    run: { id: 'run-acp-repeats', signal: new AbortController().signal } as unknown as Run,
    sessionId: 'session-acp-repeats',
    prompt: 'write the file',
    backendName: 'kimi',
    providerName: 'kimi',
    environmentId: 'environment-acp-repeats',
    interactions: {} as NativeTurnInput['interactions'],
    interactionPolicy: 'unattended-allow',
    answerInteraction: async () => {},
    onProviderSessionId: () => {},
  } satisfies NativeTurnInput
  const events: StreamEvent[] = []
  for await (const { event } of canonicalTurn(input)) events.push(event)
  return events.flatMap((event) => event.type === 'message.part.updated' && event.part.type === 'tool' ? [event.part.state] : [])
}

it('publishes a running tool call once however often the agent repeats it, and still publishes its input and result', async () => {
  const states = await toolStates([
    update({ sessionUpdate: 'tool_call', title: 'Write', status: 'pending' }),
    ...Array.from({ length: 6_500 }, (_, index) => update({ sessionUpdate: 'tool_call_update', status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: `fragment ${index}` } }] })),
    update({ sessionUpdate: 'tool_call_update', status: 'in_progress', rawInput: { path: 'notes.md' } }),
    update({ sessionUpdate: 'tool_call_update', status: 'in_progress', rawInput: { path: 'notes.md' } }),
    update({ sessionUpdate: 'tool_call_update', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'wrote it' } }] }),
    { type: ACP_TURN_SETTLED, stopReason: 'end_turn' },
  ])
  expect(states.map((state) => state.status)).toEqual(['pending', 'running', 'running', 'completed'])
  expect(states[2]).toMatchObject({ input: { path: 'notes.md' } })
  expect(states[3]).toMatchObject({ input: { path: 'notes.md' }, output: 'wrote it' })
})
