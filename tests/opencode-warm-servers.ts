import { channel } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { expect } from 'vitest'

/** Bind each prompt to the actual OpenCode server that answered a warm-up read before the caller sent it. */
export function observeWarmServers() {
  const ready = new Set<string>()
  const prompts: string[] = []
  const replies = channel('http.client.response.finish')
  const sends = channel('http.client.request.start')
  const serverOf = (request: ClientRequest & { socketPath?: string }) =>
    request.socketPath?.includes('/.cli-bridge-ocs-') ? request.socketPath : undefined
  const observe = (message: unknown) => {
    const { request, response } = message as { request: ClientRequest & { socketPath?: string }; response: IncomingMessage }
    const socket = serverOf(request)
    if (socket && request.path === '/config' && response.statusCode === 200) ready.add(socket)
  }
  // The shared opencode-http driver sends a prompt as `POST /session/:id/message` (sdk-cli-runner wire/opencode), which
  // answers when the turn ends; a turn the Bridge ends first (a long retry wait, a cancel) never gets that answer.
  const observeSend = (message: unknown) => {
    const { request } = message as { request: ClientRequest & { socketPath?: string } }
    const socket = serverOf(request)
    if (socket && request.method === 'POST' && /^\/session\/[^/?]+\/message(?:\?|$)/u.test(request.path)) prompts.push(socket)
  }
  replies.subscribe(observe)
  sends.subscribe(observeSend)
  return {
    /** Resolves once a server that is not ready now, and has taken no prompt, has answered its warm-up read. */
    nextWarm() {
      const before = new Set(ready)
      return async (timeoutMs: number) => {
        const deadline = Date.now() + timeoutMs
        while (![...ready].some((socket) => !before.has(socket) && !prompts.includes(socket))) {
          expect(Date.now(), 'a server started for the next session answered its warm-up read').toBeLessThan(deadline)
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }
    },
    beforeSend() {
      const available = new Set(ready)
      const index = prompts.length
      return () => {
        expect(prompts.length - index, 'one prompt reached a native server').toBe(1)
        const first = prompts[index]
        expect(first && available.has(first), 'the prompt used a server already warm before it arrived').toBe(true)
        return first!
      }
    },
    close: () => { replies.unsubscribe(observe); sends.unsubscribe(observeSend) },
  }
}
