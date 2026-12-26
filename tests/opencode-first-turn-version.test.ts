import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { OpencodeBackend } from '../src/backends/opencode.js'

let root: string
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** The bridge prepares OpenCode's plugin package only for a version it knows, and only a health check or a model listing
 * read one: a client that did neither had OpenCode install the package itself, a minute in every turn with a profile. */
it.each([
  ['reads the version once, before the first turn, when no client asked for it', false],
  ['does not read it again after a health check', true],
])('%s', async (_name, checked) => {
  root = mkdtempSync(join(tmpdir(), 'opencode-first-turn-'))
  const calls = join(root, 'calls'), bin = join(root, 'opencode')
  // Its version is not a release, so no npm install follows.
  writeFileSync(bin, `#!/bin/sh\necho "$1" >> '${calls}'\n[ "$1" = --version ] && echo local-build\nexit 0\n`)
  chmodSync(bin, 0o755)
  const backend = new OpencodeBackend({ bin, timeoutMs: 20_000 })
  if (checked) await backend.health()
  for (const turn of ['first', 'second']) {
    try {
      for await (const _ of backend.chat({ cwd: root, mode: 'byob', model: 'opencode/local/m', session_id: turn,
        messages: [{ role: 'user', content: turn }] }, null, new AbortController().signal)) { /* the stand-in answers nothing */ }
    } catch { /* a turn with no answer may fail; only what it started matters here */ }
  }
  const started = readFileSync(calls, 'utf8').trim().split('\n')
  expect(started.filter((call) => call === '--version')).toHaveLength(1)
  expect(started[0]).toBe('--version')
  expect(started.filter((call) => call === 'run')).toHaveLength(2)
})
