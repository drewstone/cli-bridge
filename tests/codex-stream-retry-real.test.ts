/** A real Codex against a local model server that drops its stream. Codex prints an `error` event for a retry it recovers from. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CodexBackend } from '../src/backends/codex.js'
import type { ChatDelta } from '../src/backends/types.js'
import { hostSpawner } from '../src/executors/host.js'
import type { Spawner } from '../src/executors/types.js'
import { closedNetwork, inBox } from './closed-network.js'

const codexBin = resolve('node_modules/.bin/codex')
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllEnvs()
})

closedNetwork(import.meta.url, it)

/** One turn whose first `drops` model streams are cut after they started; Codex may retry twice. */
async function turn(drops: number): Promise<{ deltas: ChatDelta[]; printed: Array<Record<string, any>>; requests: number }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-stream-retry-')))
  const home = join(root, 'home'), cwd = join(root, 'work'), printed = join(root, 'printed.jsonl'), bin = join(root, 'codex')
  mkdirSync(home)
  mkdirSync(cwd)
  // Keeps a copy of what Codex printed, and its exit status.
  writeFileSync(bin, `#!/bin/bash\nset -o pipefail\n'${codexBin}' "$@" | tee '${printed}'\n`, { mode: 0o700 })
  let requests = 0
  const model = createServer((request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/responses')) { response.writeHead(404).end(); return }
    request.resume().on('end', () => {
      requests += 1
      const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      send({ type: 'response.created', response: { id: `response-${requests}` } })
      if (requests <= drops) { setTimeout(() => response.destroy(), 50); return }
      send({ type: 'response.output_item.done', item: { id: 'message', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'recovered answer' }] } })
      send({ type: 'response.completed', response: { id: `response-${requests}`, usage: { input_tokens: 16, output_tokens: 4, total_tokens: 20 } } })
      response.end()
    })
  })
  await new Promise<void>((ready) => model.listen(0, '127.0.0.1', ready))
  cleanups.push(() => { model.closeAllConnections(); model.close(); rmSync(root, { recursive: true, force: true }) })
  const endpoint = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`
  vi.stubEnv('HOME', home)
  vi.stubEnv('CODEX_HOME', home)
  const spawner: Spawner = (program, args, options) => {
    const prompt = args.indexOf('--')
    return hostSpawner(program, [...args.slice(0, prompt),
      ...Object.entries({ name: '"Loopback"', base_url: JSON.stringify(endpoint), wire_api: '"responses"', supports_websockets: 'false',
        request_max_retries: '0', stream_max_retries: '2' }).flatMap(([key, value]) => ['-c', `model_providers.fixture.${key}=${value}`]),
      ...args.slice(prompt)],
    { ...options, env: { PATH: process.env.PATH, ...options.env, HOME: home, CODEX_API_KEY: 'loopback', OPENAI_API_KEY: 'loopback',
      CODEX_ACCESS_TOKEN: undefined, OPENAI_BASE_URL: undefined } })
  }
  const deltas: ChatDelta[] = []
  for await (const delta of new CodexBackend({ bin, timeoutMs: 60_000, spawner }).chat(
    { model: 'codex/fixture/gpt-5.4', mode: 'byob', cwd, messages: [{ role: 'user', content: 'answer' }] }, null, new AbortController().signal,
  )) deltas.push(delta)
  return { deltas, requests, printed: readFileSync(printed, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) }
}

it.skipIf(!inBox)('completes a turn whose dropped stream Codex retried', async () => {
  const { deltas, printed, requests } = await turn(1)
  expect(requests).toBe(2)
  expect(printed.map((event) => event.type)).toEqual(expect.arrayContaining(['error', 'turn.completed']))
  expect(printed.find((event) => event.type === 'error')?.message).toMatch(/^Reconnecting\.\.\. 1\/2/u)
  expect(deltas.map((delta) => delta.content ?? '').join('')).toBe('recovered answer')
  expect(deltas.at(-1)).toMatchObject({ finish_reason: 'stop' })
}, 90_000)

it.skipIf(!inBox)('fails a turn whose every stream dropped, with the last error Codex gave', async () => {
  const { deltas, printed, requests } = await turn(Infinity)
  expect(requests).toBe(3)
  const failed = printed.find((event) => event.type === 'turn.failed')
  expect(failed?.error.message).toBeTruthy()
  expect(failed?.error.message).not.toMatch(/^Reconnecting/u)
  expect(deltas.at(-1)).toMatchObject({ finish_reason: 'error', error: { message: `codex: ${failed!.error.message}` } })
}, 90_000)
