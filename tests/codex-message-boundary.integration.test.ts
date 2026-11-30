/**
 * A Codex turn whose tool use `codex exec --json` does not report, through the real Bridge listener. A real OS
 * executable writes the recorded stdout of two codex-cli 0.172.0 turns (fixtures/codex-exec-unreported-tools.ts) and
 * no model is called. Agent Runtime's provider path reads only this stream's text and settles a graph node with the
 * rule of src/runs/final-output.ts, so the final message has to keep its own line start on the stream.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'
import { FinalOutput } from '../src/runs/final-output.js'
import { CODEX_EXEC_BARE_CODE_MODE_TURN, CODEX_EXEC_IMAGE_VIEW_TURN } from './fixtures/codex-exec-unreported-tools.js'

const BEARER = 'codex-message-boundary'
let root: string, bridge: BridgeServer

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'codex-message-boundary-')))
  await mkdir(join(root, 'codex-home'))
  // An empty Codex home: the turn reads no operator login.
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  // Replays the stdout named by the workspace's recording.json, as `codex exec --json` wrote it.
  const bin = join(root, 'codex.cjs')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0) }
if (!process.argv.includes('exec')) process.exit(2)
for (const line of JSON.parse(fs.readFileSync('recording.json', 'utf8'))) process.stdout.write(line + '\\n')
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

for (const [name, recording] of [
  ['an image view', CODEX_EXEC_IMAGE_VIEW_TURN],
  ['a code-mode exec call that runs no nested tool', CODEX_EXEC_BARE_CODE_MODE_TURN],
] as const) {
  it(`streams the final message of a turn whose only tool use is ${name} as its own paragraph`, async () => {
    const cwd = await mkdtemp(join(root, 'work-'))
    await writeFile(join(cwd, 'recording.json'), JSON.stringify(recording))
    const [commentary, answer] = recording.map((line) => JSON.parse(line).item)
      .filter((item) => item?.type === 'agent_message').map((item) => String(item.text))

    const response = await fetch(`${bridge.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'codex/gpt-6.2-astra', stream: true, cwd, messages: [{ role: 'user', content: 'settle' }] }),
    })
    const body = await response.text()
    expect(response.status, body).toBe(200)
    const content = body.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
      .map((line) => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content).filter((text) => typeof text === 'string')

    expect(content).toEqual([commentary, `\n\n${answer}`])
    // What a reader of the stream's text alone settles: the final message's object, not a refusal.
    const final = new FinalOutput()
    for (const text of content) final.observe({ content: text })
    expect(final.result(true)).toEqual({ final_output: JSON.parse(answer!) })
  }, 30_000)
}
