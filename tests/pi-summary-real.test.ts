/**
 * A real Pi that summarises a long history by itself, under the read jail, against a local model server. Each summary is
 * a model call beside the turn's own, and the Bridge refuses a turn with a call Pi did not report.
 *
 * Needs Linux with a filesystem jail and a real Pi: PI_BIN, else `pi` on PATH. CLI_BRIDGE_REQUIRE_REAL_PI=1 makes a
 * missing one a failure.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PiBackend, piEnforcingJail } from '../src/backends/pi.js'
import type { ChatDelta } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'
import { testPiInferenceTransport } from './pi-inference-fixture.js'

const piBin = process.env.PI_BIN?.trim() || (() => {
  try { return execFileSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim() } catch { return '' }
})()
const jail = await piEnforcingJail('bwrap') ? 'bwrap' : await piEnforcingJail('landlock') ? 'landlock' : undefined
const enabled = Boolean(piBin && jail)
// An npm-prefix install keeps Pi's dependencies beside its entry; the jail must show that tree.
const piInstall = piBin ? /^(.*?\/node_modules)\//u.exec(realpathSync(piBin))?.[1] : undefined

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const LONG = 'history '.repeat(11_000) // about 22,000 tokens; Pi keeps the last 20,000 and summarises the rest.

/** Two turns of one session. The second runs `commands` as Pi's Bash tool, and its answer fills the context window. */
async function secondTurn(options: { commands?: string[]; prompt?: string; refuseSummaries?: { status: number; times: number } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-summary-real-')))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const commands = [...options.commands ?? []]
  let turn = 1, calls = 0, summaries = 0, input = 0, refusals = options.refuseSummaries?.times ?? 0
  const model = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    calls += 1
    const summary = text.includes('You are a context summarization assistant')
    if (summary) {
      summaries += 1
      if (refusals-- > 0) {
        response.writeHead(options.refuseSummaries!.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'summary refused' } }))
        return
      }
    }
    const command = summary || turn === 1 ? undefined : commands.shift()
    const tokens = summary ? 700 : turn === 2 && !command ? 190_000 : 100
    input += tokens
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta: unknown, finish: string | null, usage?: unknown) => response.write(`data: ${JSON.stringify({ id: 'synthetic',
      object: 'chat.completion.chunk', created: 0, model: 'summary-model', choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`)
    send(command ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command }) } }] } : { role: 'assistant', content: summary ? '## Goal' : `answer ${turn}` }, null)
    send({}, command ? 'tool_calls' : 'stop', { prompt_tokens: tokens, completion_tokens: 2, total_tokens: tokens + 2 })
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>((ready) => model.listen(0, '127.0.0.1', ready))
  cleanups.push(() => { model.closeAllConnections(); model.close(); rmSync(root, { recursive: true, force: true }) })
  const backend = new PiBackend({ bin: piBin, timeoutMs: 0, maxTurnAttempts: 1, spawner: hostSpawner, transportResolver: testPiInferenceTransport({
    upstreamBaseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, sourceAgentDir: root, sourceSessionDir: join(root, 'sessions'),
    modelConfig: { id: 'summary-model', name: 'summary-model', api: 'openai-completions', reasoning: false, input: ['text'],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4_096 },
  }) })
  const ask = async (content: string, internalId?: string) => {
    const deltas: ChatDelta[] = []
    const failure = await (async () => {
      for await (const delta of backend.chat({
        model: 'pi/synthetic/summary-model', cwd, session_id: 'summary-session', messages: [{ role: 'user', content }],
        agent_profile: { harness: 'pi', model: { provider: 'synthetic', default: 'summary-model' }, extensions: { pi: { load: [] } } },
        jailSpec: { root: join(cwd, '.home'), projectDir: cwd, readConfine: true, backend: jail!, ...(piInstall ? { extraReadablePaths: [piInstall] } : {}) },
      }, internalId === undefined ? null : { externalId: 'summary-session', backend: 'pi', internalId, cwd, turns: 1, createdAt: 0, lastUsedAt: 0, metadata: {} },
      AbortSignal.timeout(80_000))) deltas.push(delta)
    })().catch((error: Error) => error)
    return { failure, deltas, observation: deltas.findLast((delta) => delta.profile_materialization)?.profile_materialization?.inference?.observation }
  }
  const first = await ask(LONG)
  expect(first.failure).toBeUndefined()
  expect(first.deltas.at(-1)).toMatchObject({ finish_reason: 'stop' })
  turn = 2
  calls = 0
  input = 0
  return { ...await ask(options.prompt ?? LONG, first.deltas.find((delta) => delta.internal_session_id)!.internal_session_id), calls, summaries, input }
}

const answered = ({ deltas }: { deltas: ChatDelta[] }) => {
  expect(deltas.map((delta) => delta.content ?? '').join('')).toContain('answer 2')
  expect(deltas.at(-1)?.finish_reason).toMatch(/^(?:stop|tool_calls)$/u)
}

describe.skipIf(!enabled)(`a real Pi's own summaries (${piBin || 'no pi'}, ${jail ?? 'no jail'})`, () => {
  it('counts a summary and its tokens', async () => {
    const result = await secondTurn()
    expect(result).toMatchObject({ failure: undefined, calls: 2, summaries: 1 })
    answered(result)
    expect(result.observation).toMatchObject({ generationRequests: 2, usageReceipts: 2, accountingMatched: true, usage: { inputTokens: result.input } })
  }, 120_000)

  it('counts the two calls of a summary that splits a turn', async () => {
    const result = await secondTurn({ prompt: 'read both', commands: Array(2).fill('head -c 45000 /dev/zero | tr "\\0" a') })
    expect(result).toMatchObject({ failure: undefined, calls: 5, summaries: 2 })
    answered(result)
    expect(result.observation).toMatchObject({ generationRequests: 5, usageReceipts: 4, accountingMatched: true, usage: { inputTokens: result.input } })
  }, 120_000)

  it.each([
    ['is refused', { status: 400, times: 1 }, 1, 1],
    ['fails once and is retried', { status: 503, times: 1 }, 2, 2],
  ])('completes a turn whose summary %s', async (_name, refuseSummaries, summaries, usageReceipts) => {
    const result = await secondTurn({ refuseSummaries })
    expect(result).toMatchObject({ failure: undefined, calls: 1 + summaries, summaries })
    answered(result)
    expect(result.observation).toMatchObject({ generationRequests: 1 + summaries, usageReceipts, accountingMatched: true, usage: { inputTokens: result.input } })
    expect(result.deltas.some((delta) => delta.usage?.estimated_cost !== undefined)).toBe(false)
  }, 120_000)

  it('still refuses a call Pi did not make, in a turn with a summary', async () => {
    const script = "const p=Object.values(JSON.parse(require('fs').readFileSync(process.env.PI_CODING_AGENT_DIR+'/models.json')).providers)[0];"
      + "fetch(p.baseUrl+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+p.apiKey},body:JSON.stringify({model:'summary-model',messages:[]})}).then(r=>r.text())"
    const result = await secondTurn({ commands: [`node -e ${JSON.stringify(script)}`, 'true'] })
    expect(result.summaries).toBe(1)
    expect(result.failure).toMatchObject({ message: expect.stringContaining('did not match its recorded usage') })
  }, 120_000)

  it('names the exit of a Pi that died mid-answer', async () => {
    const result = await secondTurn({ commands: ['kill -9 $PPID; sleep 5'] })
    expect(result.failure).toMatchObject({ message: expect.stringMatching(/^pi exit /u) })
  }, 120_000)
})

it('required real Pi qualification is explicit', () => {
  if (process.env.CLI_BRIDGE_REQUIRE_REAL_PI === '1') expect(enabled, `pi ${piBin || 'absent'}, jail ${jail ?? 'absent'}`).toBe(true)
})
