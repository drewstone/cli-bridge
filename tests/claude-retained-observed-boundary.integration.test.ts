/**
 * A retained Claude Code session whose runner took a turn by itself after the caller's turn ended, through the
 * real Bridge listener and a stream-json stand-in. The stand-in answers each message and, after the message
 * `wake`, starts one more turn on its own (`system` `init`, an answer, a `result`) outside any Bridge turn, as
 * Claude Code does when a background task ends after the turn was settled. No model is called.
 *
 * That turn moves the native session past the boundary the Bridge recorded. An ordinary turn is refused 409
 * `context_boundary_mismatch` with both boundaries bound to the session's source run; a continuation that expects
 * the recorded boundary is refused `boundary_mismatch` with the boundary the session is at. A new operation that
 * names that boundary is the caller's acknowledgement of the move: the Bridge admits it, because the live session
 * is there. A boundary that is neither recorded nor live is still refused, and nothing reaches the runner.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canonicalCandidateDigest,
  nativeContextContinuationRequestDigest,
  nativeContextContinuationTurnDigest,
  type NativeContextBoundaryProof,
} from '@tangle-network/agent-interface'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'
import { RetainedSessionService } from '../src/sessions/retained.js'
import { SessionStore } from '../src/sessions/store.js'

const BEARER = 'claude-retained-observed-boundary'
const MODEL = 'claude-code/anthropic/sonnet'
const CAPABILITY = 'cli-bridge.native-continuation.observed-boundary.v1'

const stub = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
if (process.argv.includes('--version')) { console.log('2.1.347 (Claude Code)'); process.exit(0) }
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const log = (line) => fs.appendFileSync(path.join(process.cwd(), 'runner.log'), line + '\n')
const session = '00000000-0000-4000-8000-000000000349'
let line = 0
const id = (prefix) => prefix + '-' + (++line)
const system = (subtype, fields) => emit({ type: 'system', subtype, session_id: session, uuid: id('s'), ...fields })
const finish = (text) => {
  // Claude streams its text as deltas (--include-partial-messages); the shared driver reads the text from them.
  emit({ type: 'stream_event', uuid: id('e'), session_id: session, parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
  emit({ type: 'assistant', uuid: id('a'), parent_tool_use_id: null, message: { id: id('m'), model: 'claude-sonnet', content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false, usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0 })
}
system('init', { model: 'claude-sonnet', permissionMode: 'default' })
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type !== 'user') return
  const text = String(message.message.content[0].text)
  log('turn ' + JSON.stringify(text))
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  emit({ type: 'user', uuid: id('u'), parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } })
  const answer = () => {
    finish('RAN ' + text)
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
  }
  if (text.startsWith('slow ')) setTimeout(answer, 3000)
  else answer()
  // The turn Claude Code starts by itself when a background task ends after the caller's turn.
  if (text === 'wake') setTimeout(() => {
    system('init', { model: 'claude-sonnet', permissionMode: 'default' })
    finish('The background check finished.')
    log('self-started turn')
  }, 300)
})
`

type Acknowledgement = {
  status: string
  actualBoundary?: NativeContextBoundaryProof
  message?: string
}

describe('retained Claude session: a continuation that names the boundary the runner moved to', () => {
  let root: string, bridge: BridgeServer, start: () => Promise<BridgeServer>

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-observed-boundary-')))
    const bin = join(root, 'claude.cjs')
    await writeFile(bin, `#!${process.execPath}\n${stub}`, { mode: 0o700 })
    start = async () => await startServer({
      config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'claude', CLAUDE_BIN: bin }), port: 0 },
      cwd: root, quiet: true, handleSignals: false,
    })
    bridge = await start()
  }, 60_000)
  afterAll(async () => {
    await bridge?.close()
    await rm(root, { recursive: true, force: true })
  })

  const call = async (path: string, body?: unknown) => await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  const until = async (condition: () => boolean, what: string): Promise<void> => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (condition()) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  /** Holds the next `count` continuations at the door of the session service, then lets all in at once. */
  const letInTogether = (count: number): (() => void) => {
    const enter = RetainedSessionService.prototype.continueNative
    const waiting: Array<() => void> = []
    const door = vi.spyOn(RetainedSessionService.prototype, 'continueNative').mockImplementation(
      function (this: RetainedSessionService, ...request: Parameters<typeof enter>) {
        return new Promise<Awaited<ReturnType<typeof enter>>>((resolve, reject) => {
          waiting.push(() => { enter.apply(this, request).then(resolve, reject) })
          if (waiting.length === count) for (const go of waiting) go()
        })
      },
    )
    return () => door.mockRestore()
  }

  /** A native continuation of `source`'s run that expects `expected`, as the Agent Interface defines it. */
  const continuation = (operationId: string, prompt: string, source: NativeContextBoundaryProof, expected: NativeContextBoundaryProof) => {
    const turn = { prompt }
    const material = {
      operationId,
      turnDigest: nativeContextContinuationTurnDigest(turn),
      run: {
        runId: source.runId,
        provider: source.provider,
        environmentId: source.environmentId,
        sessionId: source.sessionId,
        executionId: source.executionId,
        requestDigest: source.requestDigest,
      },
      expectedBoundary: expected,
    }
    return { request: { ...material, requestDigest: nativeContextContinuationRequestDigest(material) }, turn }
  }

  it('advertises the admission on its root document', async () => {
    const document = await (await call('/')).json() as { capabilities: Record<string, unknown> }
    expect(document.capabilities.nativeContinuation).toBe(CAPABILITY)
  })

  /**
   * A session whose first turn was `wake`, after the runner's self-started turn: its recorded boundary (the durable
   * proof of its source run) and what the runner has received.
   */
  const wokenSession = async (id: string) => {
    const cwd = await mkdtemp(join(root, 'work-'))
    const runnerLog = () => existsSync(join(cwd, 'runner.log')) ? readFileSync(join(cwd, 'runner.log'), 'utf8') : ''
    const turnsReceived = () => runnerLog().split('\n').filter((line) => line.startsWith('turn '))
    const created = await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: 'unattended-allow' })
    expect(created.status, await created.clone().text()).toBeLessThan(300)
    const started = await call(`/v1/sessions/${id}/turns`, { message: 'wake', turn_id: `${id}-turn-1`, run_id: `${id}-run-1`, execution_id: `${id}-execution-1` })
    expect(started.status, await started.clone().text()).toBe(202)
    await until(() => runnerLog().includes('self-started turn'), 'the self-started turn')
    let recorded: NativeContextBoundaryProof | undefined
    for (let attempt = 0; attempt < 100 && recorded === undefined; attempt++) {
      const session = await (await call(`/v1/sessions/${id}`)).json() as { turns?: number; context_boundary?: NativeContextBoundaryProof | null }
      if (session.turns === 1 && session.context_boundary && 'boundary' in session.context_boundary) recorded = session.context_boundary
      else await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!recorded) throw new Error('the first turn recorded no boundary')
    // Give the Bridge a moment to read the self-started turn's output.
    await new Promise((resolve) => setTimeout(resolve, 500))
    return { recorded, turnsReceived }
  }

  it('refuses an ordinary turn with both boundaries, and admits a continuation from the live one', async () => {
    const id = 'observed-boundary-turn'
    try {
      const { recorded, turnsReceived } = await wokenSession(id)
      const refused = await call(`/v1/sessions/${id}/turns`, { message: 'next', turn_id: `${id}-turn-2`, run_id: `${id}-run-2`, execution_id: `${id}-execution-2` })
      const refusal = await refused.json() as { error: { type: string; message: string; expected_boundary?: NativeContextBoundaryProof; actual_boundary?: NativeContextBoundaryProof } }
      expect(refused.status, JSON.stringify(refusal)).toBe(409)
      expect(refusal.error.type).toBe('context_boundary_mismatch')
      expect(refusal.error.expected_boundary).toEqual(recorded)
      const actual = refusal.error.actual_boundary
      if (!actual) throw new Error(`the refusal named no actual boundary: ${JSON.stringify(refusal)}`)
      // Bound to the session's source run, not to the refused turn's run.
      expect(actual).toMatchObject({ runId: recorded.runId, provider: recorded.provider, environmentId: recorded.environmentId,
        sessionId: recorded.sessionId, executionId: recorded.executionId, requestDigest: recorded.requestDigest })
      expect(actual.boundary).not.toEqual(recorded.boundary)
      expect(turnsReceived()).toEqual(['turn "wake"'])

      const named = await call(`/v1/sessions/${id}/continue`, continuation('operation-after-turn', 'second', recorded, actual))
      const namedBody = await named.json() as { acknowledgement: Acknowledgement; result?: { text?: string } }
      expect(named.status, JSON.stringify(namedBody)).toBe(200)
      expect(namedBody.acknowledgement.status).toBe('accepted')
      expect(namedBody.result?.text, JSON.stringify(namedBody).slice(0, 2000)).toContain('RAN second')
      expect(turnsReceived()).toEqual(['turn "wake"', 'turn "second"'])
    } finally {
      await call(`/v1/sessions/${id}/close`, {})
    }
  }, 90_000)

  it('admits a new operation that names the live boundary, and refuses one that names neither', async () => {
    const id = 'observed-boundary'
    try {
      const { recorded, turnsReceived } = await wokenSession(id)

      // 1. The recorded boundary is stale: refused, with where the session is now.
      const stale = await call(`/v1/sessions/${id}/continue`, continuation('operation-stale', 'first', recorded, recorded))
      const staleBody = await stale.json() as { acknowledgement: Acknowledgement }
      expect(stale.status, JSON.stringify(staleBody)).toBe(409)
      expect(staleBody.acknowledgement.status).toBe('boundary_mismatch')
      const actual = staleBody.acknowledgement.actualBoundary
      if (!actual) throw new Error(`the refusal named no actual boundary: ${JSON.stringify(staleBody)}`)
      expect(actual).toMatchObject({ runId: recorded.runId, sessionId: recorded.sessionId, executionId: recorded.executionId })
      expect(actual.boundary).not.toEqual(recorded.boundary)

      // 3. A boundary that is neither recorded nor live is still refused, and nothing reaches the runner.
      const nowhere = { ...actual, boundary: { kind: 'revision' as const, revision: 'claude:nowhere' } }
      const wrong = await call(`/v1/sessions/${id}/continue`, continuation('operation-nowhere', 'nowhere', recorded, nowhere))
      const wrongBody = await wrong.json() as { acknowledgement: Acknowledgement }
      expect(wrong.status, JSON.stringify(wrongBody)).toBe(409)
      expect(wrongBody.acknowledgement.status).toBe('boundary_mismatch')
      expect(turnsReceived()).toEqual(['turn "wake"'])

      // 2. A new operation naming the boundary the refusal reported is admitted and runs.
      const named = await call(`/v1/sessions/${id}/continue`, continuation('operation-named', 'second', recorded, actual))
      const namedBody = await named.json() as { acknowledgement: Acknowledgement; result?: { text?: string } }
      expect(named.status, JSON.stringify(namedBody)).toBe(200)
      expect(namedBody.acknowledgement.status).toBe('accepted')
      expect(namedBody.acknowledgement.actualBoundary?.boundary).toEqual(actual.boundary)
      expect(namedBody.result?.text, JSON.stringify(namedBody).slice(0, 2000)).toContain('RAN second')
      expect(turnsReceived()).toEqual(['turn "wake"', 'turn "second"'])
      // The refusal in 3 named where the live session was, not the stale record.
      expect(wrongBody.acknowledgement.actualBoundary?.boundary).toEqual(actual.boundary)
    } finally {
      await call(`/v1/sessions/${id}/close`, {})
    }
  }, 90_000)

  it('runs a continuation asked for again after the Bridge died between recording it and admitting its run', async () => {
    const id = 'continued-after-restart'
    const cwd = await mkdtemp(join(root, 'work-'))
    const turnsReceived = () => readFileSync(join(cwd, 'runner.log'), 'utf8').split('\n').filter((line) => line.startsWith('turn '))
    const boundaryAfter = async (turns: number): Promise<NativeContextBoundaryProof> => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const session = await (await call(`/v1/sessions/${id}`)).json() as { turns?: number; context_boundary?: NativeContextBoundaryProof | null }
        if (session.turns === turns && session.context_boundary && 'boundary' in session.context_boundary) return session.context_boundary
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error(`turn ${turns} recorded no boundary`)
    }
    expect((await call('/v1/sessions', { id, model: MODEL, cwd, interaction_policy: 'unattended-allow' })).status).toBeLessThan(300)
    const started = await call(`/v1/sessions/${id}/turns`, { message: 'first', turn_id: `${id}-turn-1`, run_id: `${id}-run-1`, execution_id: `${id}-execution-1` })
    expect(started.status, await started.clone().text()).toBe(202)
    const first = await boundaryAfter(1)
    const second = await call(`/v1/sessions/${id}/continue`, continuation('operation-before-restart', 'second', first, first))
    expect(second.status, await second.clone().text()).toBe(200)
    const source = await boundaryAfter(2)

    // What a Bridge leaves when its host goes down at that moment: the operation, and no run under its id.
    await bridge.close()
    const lost = continuation('operation-over-restart', 'slow third', source, source)
    const store = new SessionStore(join(root, 'state'))
    try {
      const known = store.getRetainedControlOperation('operation-before-restart')
      if (!known) throw new Error('the first continuation was not recorded')
      expect(store.recordRetainedControlOperation({ ...known, operationId: lost.request.operationId,
        runId: `native-continuation:${canonicalCandidateDigest({ operationId: lost.request.operationId })}`,
        requestDigest: lost.request.requestDigest, acknowledgement: { status: 'pending', actualBoundary: source } })).toBe(true)
    } finally {
      store.close()
    }
    // The runner answers after three seconds, so a retry that queued for its own turn would give up first and
    // store its failure as the operation's outcome, over the run that succeeds.
    vi.stubEnv('BRIDGE_RETAINED_INPUT_QUEUE_TIMEOUT_MS', '1000')
    bridge = await start().finally(() => vi.unstubAllEnvs())

    try {
      // Two callers retry, and both have read "nothing ran" before either starts the run: one run, one answer.
      const reopen = letInTogether(2)
      const retries = await Promise.all([lost, lost].map(async (request) => await call(`/v1/sessions/${id}/continue`, request)))
        .finally(reopen)
      for (const again of retries) {
        const body = await again.json() as { acknowledgement: Acknowledgement; result?: { text?: string } }
        expect(again.status, JSON.stringify(body)).toBe(200)
        expect(['accepted', 'replayed']).toContain(body.acknowledgement.status)
        expect(body.result?.text).toContain('RAN slow third')
      }
      // Asked for once more, it answers with the run it had, and the runner hears nothing new.
      const replayed = await (await call(`/v1/sessions/${id}/continue`, lost)).json() as { acknowledgement: Acknowledgement; result?: { text?: string } }
      expect(replayed.acknowledgement.status).toBe('replayed')
      expect(replayed.result?.text).toContain('RAN slow third')
      expect(turnsReceived()).toEqual(['turn "first"', 'turn "second"', 'turn "slow third"'])
    } finally {
      await call(`/v1/sessions/${id}/close`, {})
    }
  }, 90_000)
})
