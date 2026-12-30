import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OpencodeBackend } from '../src/backends/opencode.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'opencode-first-turn-')) })
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })

/** A stand-in OpenCode that records each start; `version` is what it does for `--version`. */
function standIn(version: string) {
  const calls = join(root, 'calls'), bin = join(root, 'opencode')
  writeFileSync(bin, `#!/bin/sh\necho "$1" >> '${calls}'\nif [ "$1" = --version ]; then ${version}; fi\nexit 0\n`)
  chmodSync(bin, 0o755)
  const backend = new OpencodeBackend({ bin, timeoutMs: 20_000 })
  const turn = async (id: string, signal = new AbortController().signal): Promise<void> => {
    try {
      for await (const _ of backend.chat({ cwd: root, mode: 'byob', model: 'opencode/local/m', session_id: id,
        messages: [{ role: 'user', content: id }] }, null, signal)) { /* the stand-in answers nothing */ }
    } catch { /* a turn with no answer may fail; only what it started matters here */ }
  }
  return { backend, turn, started: () => readFileSync(calls, 'utf8').trim().split('\n') }
}
// Not a release, so no npm install follows.
const ANSWERS = 'echo local-build'

/** The bridge prepares OpenCode's plugin package only for a version it knows, and only a health check or a model listing
 * read one: a client that did neither had OpenCode install the package itself, a minute in every turn with a profile. */
it('reads the version once, before the first turn, when no client asked for it', async () => {
  const { turn, started } = standIn(ANSWERS)
  await turn('first')
  await turn('second')
  expect(started()).toEqual(['--version', 'run', 'run'])
})

it('does not read it again after a health check', async () => {
  const { backend, turn, started } = standIn(ANSWERS)
  await backend.health()
  await turn('first')
  expect(started()).toEqual(['--version', 'run'])
})

it('runs the turn when the version check never ends', async () => {
  vi.stubEnv('BRIDGE_RETAINED_HEALTH_PROBE_TIMEOUT_MS', '1000')
  const { turn, started } = standIn('exec sleep 300')
  await turn('first')
  expect(started()).toEqual(['--version', 'run'])
}, 20_000)

it('stops waiting for the version when the turn is cancelled', async () => {
  vi.stubEnv('BRIDGE_RETAINED_HEALTH_PROBE_TIMEOUT_MS', '300000')
  const { turn, started } = standIn('exec sleep 300')
  const cancel = new AbortController()
  const running = turn('first', cancel.signal)
  await vi.waitFor(() => { expect(started()).toContain('--version') }, { timeout: 10_000 })
  cancel.abort()
  await running
}, 20_000)

it('reads the version again on the next turn after a check that failed', async () => {
  const { turn, started } = standIn(`[ -e "$0.failed" ] || { touch "$0.failed"; exit 1; }; ${ANSWERS}`)
  await turn('first')
  await turn('second')
  await turn('third')
  expect(started()).toEqual(['--version', 'run', '--version', 'run', 'run'])
})
