/**
 * HTTP face of retained interactive sessions. docs/design/interactive-terminal.md is the contract.
 *
 * Every body is an Agent Interface schema inside the `{ success, data }` envelope the sandbox sidecar
 * uses for the same operations, so one client serves both places. Terminal frames and observer events
 * are server-sent events with a replay cursor, like every other stream of this Bridge.
 */

import type { Context, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import {
  AgentInteractiveSessionAttachSchema,
  AgentInteractiveSessionControlClaimRequestSchema,
  AgentInteractiveSessionControlClaimSchema,
  AgentInteractiveSessionPromptCommandSchema,
  AgentInteractiveSessionRefSchema,
  AgentInteractiveSessionStopCommandSchema,
  TerminalInputSchema,
  TerminalResizeSchema,
} from '@tangle-network/agent-interface/environment-provider'
import type { Config } from '../config.js'
import { interactiveRunners } from '../interactive/launch.js'
import { resolveExecutable } from '../interactive/pty.js'
import { InteractiveError, InteractiveSessions } from '../interactive/sessions.js'

const HEARTBEAT_MS = 15_000
const connectionId = z.string().min(1).max(512)
const attachBody = z.strictObject({ ref: AgentInteractiveSessionRefSchema, ...AgentInteractiveSessionAttachSchema.shape })
const controlBody = z.strictObject({ ref: AgentInteractiveSessionRefSchema, control: AgentInteractiveSessionControlClaimSchema })
const inputBody = z.strictObject({ connectionId, control: AgentInteractiveSessionControlClaimSchema, ...TerminalInputSchema.shape })
const resizeBody = z.strictObject({ connectionId, control: AgentInteractiveSessionControlClaimSchema, ...TerminalResizeSchema.shape })
const detachBody = z.strictObject({ connectionId })

/** What a provider advertises as `interactiveAgent` for a Bridge that serves these routes. */
const INTERACTIVE_AGENT = {
  start: true, control: true, status: true, attach: true, reattach: true, sendPrompt: true, input: true, resize: true, stop: true,
} as const

export function mountInteractive(app: Hono, deps: { config: Config; cwd: string; shutdownHooks: Array<() => Promise<void>> }): void {
  // Runner terminals belong to this process: they close with it.
  const sessions = new InteractiveSessions(deps.config, deps.cwd)
  deps.shutdownHooks.push(() => sessions.shutdown())
  const ok = (c: Context, data: unknown) => c.json({ success: true, data })

  app.get('/v1/interactive', (c) => ok(c, {
    interactiveAgent: INTERACTIVE_AGENT,
    runners: Object.fromEntries(interactiveRunners().map((runner) => {
      const bin = { 'claude-code': deps.config.claudeBin, codex: deps.config.codexBin, pi: deps.config.piBin, opencode: deps.config.opencodeBin }[runner]
      return [runner, { installed: resolveExecutable(bin, process.env.PATH) !== null }]
    })),
    sessions: sessions.list().map((status) => ({ status })),
  }))

  app.post('/v1/interactive/:sid', (c) => answer(c, async () => ok(c, sessions.start(c.req.param('sid'), await json(c)))))

  app.get('/v1/interactive/:sid', (c) => answer(c, async () => ok(c, { status: sessions.status(c.req.param('sid')) })))

  app.delete('/v1/interactive/:sid', (c) => answer(c, async () =>
    ok(c, await sessions.stop(c.req.param('sid'), AgentInteractiveSessionStopCommandSchema.parse(await json(c))))))

  app.post('/v1/interactive/:sid/control', (c) => answer(c, async () =>
    ok(c, sessions.claimControl(c.req.param('sid'), AgentInteractiveSessionControlClaimRequestSchema.parse(await json(c))))))

  app.post('/v1/interactive/:sid/control/validate', (c) => answer(c, async () => {
    const body = controlBody.parse(await json(c))
    sessions.validateControl(c.req.param('sid'), body.ref, body.control)
    return ok(c, { valid: true })
  }))

  app.post('/v1/interactive/:sid/prompt', (c) => answer(c, async () =>
    ok(c, await sessions.prompt(c.req.param('sid'), AgentInteractiveSessionPromptCommandSchema.parse(await json(c))))))

  app.post('/v1/interactive/:sid/terminal/attach', (c) => answer(c, async () => {
    const body = attachBody.parse(await json(c))
    return ok(c, sessions.attach(c.req.param('sid'), {
      ref: body.ref, control: body.control,
      ...(body.cols === undefined ? {} : { cols: body.cols }), ...(body.rows === undefined ? {} : { rows: body.rows }),
    }))
  }))

  app.post('/v1/interactive/:sid/terminal/input', (c) => answer(c, async () => {
    sessions.input(c.req.param('sid'), inputBody.parse(await json(c)))
    return ok(c, { accepted: true })
  }))

  app.post('/v1/interactive/:sid/terminal/resize', (c) => answer(c, async () =>
    ok(c, sessions.resize(c.req.param('sid'), resizeBody.parse(await json(c))))))

  app.post('/v1/interactive/:sid/terminal/detach', (c) => answer(c, async () =>
    ok(c, sessions.detach(c.req.param('sid'), detachBody.parse(await json(c)).connectionId))))

  app.get('/v1/interactive/:sid/terminal', (c) => answer(c, async () => {
    const connection = connectionId.parse(c.req.query('connectionId'))
    const reader = new AbortController()
    const frames = sessions.terminalEvents(c.req.param('sid'), connection, cursor(c), reader.signal)
    return events(c, frames, reader, (frame) => ({ data: JSON.stringify(frame), ...(frame.type === 'output' ? { id: String(frame.seq) } : {}) }))
  }))

  app.get('/v1/interactive/:sid/events', (c) => answer(c, async () => {
    const reader = new AbortController()
    const envelopes = sessions.observerEvents(c.req.param('sid'), cursor(c), reader.signal)
    return events(c, envelopes, reader, (envelope) => ({ data: JSON.stringify(envelope), id: String(envelope.sequence) }))
  }))
}

/** `since` is the first item wanted; a reconnect's `Last-Event-ID` is the last one received. */
function cursor(c: Context): number | undefined {
  const since = c.req.query('since')
  const last = c.req.header('last-event-id')
  const value = since ?? last
  if (value === undefined) return undefined
  if (!/^(0|[1-9][0-9]{0,15})$/u.test(value)) throw new InteractiveError('the replay cursor must be a non-negative integer', 400, 'invalid_cursor')
  return since === undefined ? Number(value) + 1 : Number(value)
}

function events<T>(c: Context, source: AsyncGenerator<T>, reader: AbortController, render: (item: T) => { data: string; id?: string }): Response {
  return streamSSE(c, async (stream) => {
    stream.onAbort(() => reader.abort())
    // Proxies close an idle stream; a comment keeps a quiet terminal's connection open.
    const heartbeat = setInterval(() => { void stream.write(': keepalive\n\n').catch(() => {}) }, HEARTBEAT_MS)
    try {
      for await (const item of source) {
        if (stream.aborted) break
        await stream.writeSSE(render(item))
      }
    } finally {
      clearInterval(heartbeat)
      reader.abort()
    }
  })
}

async function json(c: Context): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    throw new InteractiveError('the request body is not JSON', 400, 'invalid_request')
  }
}

async function answer(c: Context, handle: () => Promise<Response>): Promise<Response> {
  try {
    return await handle()
  } catch (error) {
    if (error instanceof InteractiveError) return c.json({ success: false, error: { code: error.code, message: error.message } }, error.status)
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]
      const message = issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'the request does not match the contract'
      return c.json({ success: false, error: { code: 'invalid_request', message } }, 400)
    }
    return c.json({ success: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } }, 500)
  }
}
