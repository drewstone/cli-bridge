/**
 * pnpm exec tsx scripts/verify-interactive-records.ts [path-to-harness-sessions/test/fixtures]
 *
 * Replay the original trace-proof CLI records, without a runner, credentials or inference. Their
 * provenance is in packages/harness-sessions/test/sessions.test.ts at the SDK revision below.
 * No local fixtures argument means download the four immutable public blobs and verify each digest.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { SessionObserver, type ObserverInput } from '../src/interactive/observer.js'

const revision = 'f98813f973ca7f5b33aa4dde27b9eef5e3a632ab'
const url = `https://raw.githubusercontent.com/tangle-network/agent-sdk/${revision}/packages/harness-sessions/test/fixtures`
const root = await mkdtemp(join(tmpdir(), 'bridge-native-records-'))

async function capture(path: string, digest: string, dir: string): Promise<string> {
  const bytes = process.argv[2]
    ? await readFile(join(process.argv[2], path))
    : Buffer.from(await (await fetch(`${url}/${path}`, { signal: AbortSignal.timeout(20_000) })).arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, path)
  const dest = join(dir, basename(path))
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, bytes)
  return dest
}

type Input = Omit<ObserverInput, 'runId' | 'lastOutputAt'>
async function observe(input: Input) {
  const observer = new SessionObserver({ ...input, runId: 'interactive-proof', lastOutputAt: Date.now })
  observer.start()
  // finish() forces the same last read without depending on host speed or a polling race.
  await observer.finish({ stopped: false, exitCode: 0 })
  const events = []
  for await (const { event } of observer.read(undefined, AbortSignal.timeout(5000))) events.push(event)
  const ids = new Set(events.flatMap(event => event.type === 'message.part.updated' ? [event.part.sessionID] : []))
  const warnings = events.flatMap(event => event.type === 'warning' ? [event.code] : [])
  const raw = events.filter(event => event.type === 'raw').length
  return { id: observer.nativeSessionId, ids: [...ids], warnings, raw }
}

function unavailable(result: Awaited<ReturnType<typeof observe>>) {
  assert.deepEqual(result, { id: undefined, ids: [], warnings: ['observer-unavailable'], raw: 0 })
}

try {
  const first = '7b2f3c4e-1d2a-4b5c-8e9f-0a1b2c3d4e5f'
  const second = '9c8d7e6f-5a4b-4c3d-9e2f-1a0b9c8d7e6f'
  const project = join(root, '.pi', 'agent', 'sessions', '--work-ws--')
  const earlier = await capture(`pi/2026-10-05T00-42-50-830Z_${first}.jsonl`, '6958807a992ae16f8948c1b5c37bd49b65ca5157c3aba1ee0a57dee127ba683e', project)
  const pi: Input = { runner: 'pi', env: { HOME: root }, cwd: '/work/ws', startedAtMs: Date.parse('2026-10-05T00:42:50Z') }
  // The only record on disk at first belongs to the *other* terminal.
  const beforeWrite = await observe({ ...pi, nativeSessionId: second })
  const later = await capture(`pi/2026-10-05T00-42-59-018Z_${second}.jsonl`, '85102949c9f5bb5916ac56adeec539d43613c163750b3b4c298e1c46eff131dc', project)
  const [completed, failed] = await Promise.all([first, second].map(nativeSessionId => observe({ ...pi, nativeSessionId })))
  console.log('Pi before own record, then simultaneous observers', { beforeWrite, completed, failed })
  unavailable(beforeWrite)
  assert.deepEqual(completed, { id: first, ids: [first], warnings: [], raw: 6 })
  assert.deepEqual(failed, { id: second, ids: [second], warnings: ['turn-error'], raw: 1 })
  unavailable(await observe(pi))
  const redirected = { ...pi, nativeSessionId: second, env: { HOME: root, PI_CODING_AGENT_SESSION_DIR: project } }
  assert.deepEqual(await observe(redirected), failed)

  // An exact file name cannot override the identity inside a record, or distinguish two copies.
  await rename(earlier, earlier.replace(first, second))
  unavailable(await observe(redirected))
  await rm(later)
  unavailable(await observe(redirected))

  const codexId = '01a108e5-81d9-71b0-9cec-e5d33586604f'
  const codex: Input = { runner: 'codex', env: { CODEX_HOME: root }, cwd: '/home/agent', startedAtMs: Date.parse('2026-10-04T21:50:21Z') }
  const start = new Date(codex.startedAtMs)
  const pad = (x: number) => String(x).padStart(2, '0')
  const day = join(root, 'sessions', String(start.getFullYear()), pad(start.getMonth() + 1), pad(start.getDate()))
  await capture(`codex/rollout-2026-10-04T21-50-21-${codexId}.jsonl`, 'fe48e4c12549bf64035dba98acf469ca0d470cbbb63a82f98d64d0b69349646d', day)
  const database = await capture('opencode/opencode.db', 'd787864719a75b4dc8549e64363628df93247f4f9891ccbfb4bcd42f3e0f9a8d', join(root, 'opencode'))
  const opencode: Input = { runner: 'opencode', env: { XDG_DATA_HOME: root }, cwd: '/home/agent', startedAtMs: 1791150694734 }
  const openId = 'ses_ef7195eb2ffeZVueR3r0KnCUON'
  for (const [input, id] of [[codex, codexId], [opencode, openId]] as const) {
    const unknown = await observe(input)
    const exact = await observe({ ...input, nativeSessionId: id })
    console.log(input.runner, { unknown, exact })
    unavailable(unknown)
    assert.deepEqual(exact.ids, [id])
    assert.equal(exact.id, id)
    assert.ok(exact.raw > 0)
    assert.deepEqual(exact.warnings, [])
  }
  const explicit = await observe({ ...opencode, nativeSessionId: openId, env: { HOME: root, OPENCODE_DB: database } })
  assert.deepEqual(explicit.ids, [openId])
  console.log('Verified native sessions from SDK', revision)
} finally {
  await rm(root, { recursive: true, force: true })
}
