import { channel } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { expect } from 'vitest'

/** Bind each prompt to the actual OpenCode server that answered a warm-up read before the caller sent it. */
export function observeWarmServers() {
  const ready = new Set<string>()
  const prompts: string[] = []
  const replies = channel('http.client.response.finish')
  const observe = (message: unknown) => {
    const { request, response } = message as { request: ClientRequest & { socketPath?: string }; response: IncomingMessage }
    const socket = request.socketPath
    if (!socket?.includes('/.cli-bridge-ocs-')) return
    if (request.path === '/config' && response.statusCode === 200) ready.add(socket)
    // The shared opencode-http driver sends a prompt as `POST /session/:id/message` (sdk-cli-runner wire/opencode).
    if (request.method === 'POST' && /^\/session\/[^/?]+\/message(?:\?|$)/u.test(request.path) && response.statusCode === 200) prompts.push(socket)
  }
  replies.subscribe(observe)
  return {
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
    close: () => replies.unsubscribe(observe),
  }
}
