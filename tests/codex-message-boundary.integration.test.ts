/**
 * Codex turns through the real Bridge. A real OS executable writes the recorded stdout of codex-cli 0.172.0 turns
 * (fixtures/codex-exec-turns.ts) and no model is called. Agent Runtime's provider path reads only this stream's text
 * and tool calls and settles a graph node with the rule of src/runs/final-output.ts, so a final message after tool use
 * that codex does not report has to keep its own line start on the stream, also when a resumed runner writes it.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { CodexBackend } from '../src/backends/codex.js'
import type { ChatDelta } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'
import type { Spawner } from '../src/executors/types.js'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'
import { FinalOutput } from '../src/runs/final-output.js'
import {
  CODEX_EXEC_BARE_CODE_MODE_TURN, CODEX_EXEC_IMAGE_VIEW_TURN, CODEX_EXEC_REPORTED_COMMAND_TURN,
} from './fixtures/codex-exec-turns.js'

const BEARER = 'codex-message-boundary'
let root: string, bin: string, bridge: BridgeServer

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'codex-message-boundary-')))
  await mkdir(join(root, 'codex-home'))
  // An empty Codex home: the turn reads no operator login.
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  // The workspace's recording.json lists one stdout per runner: `codex exec`, then `codex exec resume`. A runner
  // that a later one resumes dies by SIGABRT after its lines, before its terminal event.
  bin = join(root, 'codex.cjs')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0) }
if (!process.argv.includes('exec')) process.exit(2)
const runs = JSON.parse(fs.readFileSync('recording.json', 'utf8'))
const run = runs[process.argv.includes('resume') ? 1 : 0]
for (const line of run) fs.writeSync(1, line + '\\n')
if (run !== runs.at(-1)) process.abort()
`, { mode: 0o700 })
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}, 60_000)

afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const workspace = async (...runs: string[][]): Promise<string> => {
  const cwd = await mkdtemp(join(root, 'work-'))
  await writeFile(join(cwd, 'recording.json'), JSON.stringify(runs))
  return cwd
}

const messages = (lines: string[]): string[] => lines.map((line) => JSON.parse(line).item)
  .filter((item) => item?.type === 'agent_message').map((item) => String(item.text))

/** The stream's text deltas, and what a reader of only its text and tool calls settles. */
const read = (deltas: ChatDelta[]): { content: string[]; settled: unknown } => {
  const final = new FinalOutput()
  for (const { content, tool_calls } of deltas) final.observe({ ...(content ? { content } : {}), ...(tool_calls ? { tool_calls } : {}) })
  return { content: deltas.flatMap((delta) => delta.content ? [delta.content] : []), settled: final.result(true)?.final_output }
}

const listen = async (cwd: string): Promise<ChatDelta[]> => {
  const response = await fetch(`${bridge.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'codex/gpt-6.2-astra', stream: true, cwd, messages: [{ role: 'user', content: 'settle' }] }),
  })
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return body.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)).choices?.[0]?.delta).filter(Boolean)
}

for (const [name, recording] of [
  ['an image view', CODEX_EXEC_IMAGE_VIEW_TURN],
  ['a code-mode exec call that runs no nested tool', CODEX_EXEC_BARE_CODE_MODE_TURN],
] as const) {
  it(`streams the final message of a turn whose only tool use is ${name} as its own paragraph`, async () => {
    const [commentary, answer] = messages(recording)
    const { content, settled } = read(await listen(await workspace(recording)))
    expect(content).toEqual([commentary, `\n\n${answer}`])
    expect(settled).toEqual(JSON.parse(answer!))
  }, 30_000)
}

it('streams the messages around a reported tool call as codex wrote them', async () => {
  const [commentary, answer] = messages(CODEX_EXEC_REPORTED_COMMAND_TURN)
  const { content, settled } = read(await listen(await workspace(CODEX_EXEC_REPORTED_COMMAND_TURN)))
  // The reported call bounds the final message for the reader, so the Bridge adds nothing to the text.
  expect(content).toEqual([commentary, answer])
  expect(settled).toEqual(JSON.parse(answer!))
}, 30_000)

it('keeps the boundary when a resumed runner writes the final message', async () => {
  // Killed during the image view, the runner had published only the commentary; the resumed one writes the answer.
  const [started, turn, commentary, answer, completed] = CODEX_EXEC_IMAGE_VIEW_TURN
  const cwd = await workspace([started!, turn!, commentary!], [started!, turn!, answer!, completed!])
  // The gate hosts have no systemd user manager, so this spawner names the scope that scoped-host's cgroup.kill
  // proves drained in production; the processes and the signal are real.
  const spawner: Spawner = Object.assign(
    async (...call: Parameters<Spawner>) => ({ ...(await hostSpawner(...call)), scope: 'codex-message-boundary.scope' }),
    { executionEnvironment: hostSpawner.executionEnvironment })
  const backend = new CodexBackend({ bin, timeoutMs: 0, spawner })
  const deltas: ChatDelta[] = []
  for await (const delta of backend.chat(
    { model: 'codex/gpt-6.2-astra', mode: 'byob', cwd, messages: [{ role: 'user', content: 'settle' }] }, null, new AbortController().signal,
  )) deltas.push(delta)

  expect(deltas.find((delta) => delta.continuation)?.continuation).toMatchObject({ reason: 'runner_exit', previous_exit: 'SIGABRT' })
  const [said, settledText] = messages([commentary!, answer!])
  const { content, settled } = read(deltas)
  expect(content).toEqual([said, `\n\n${settledText}`])
  expect(settled).toEqual(JSON.parse(settledText!))
}, 60_000)
