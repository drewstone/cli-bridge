/**
 * The model of a kept-open Codex session, through the real Bridge listener: the one named when the session is created
 * is on its first `turn/start`, one selected later replaces it, and a runner started again takes the current one.
 * Codex is tests/fixtures/codex-app-server.cjs, which records every request; a thread it opens reports the model
 * `fixture-model`, as Codex reports its own default. No model is called.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const BEARER = 'codex-live-model'
const CHOSEN = 'gpt-6.3-astra'
const LATER = 'gpt-6.2-astra'

type Entry = Record<string, any>

let root: string, bridge: BridgeServer
let counter = 0
const opened: string[] = []

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'codex-live-model-')))
  for (const name of ['bin', 'work', 'codex-home']) await mkdir(join(root, name))
  const bin = join(root, 'bin', 'codex')
  await writeFile(bin, `#!${process.execPath}\n${await readFile(join(import.meta.dirname, 'fixtures', 'codex-app-server.cjs'), 'utf8')}`, { mode: 0o700 })
  vi.stubEnv('CODEX_HOME', join(root, 'codex-home'))
  for (const name of ['CODEX_TANGLE_ROUTER_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) vi.stubEnv(name, '')
  bridge = await startServer({
    config: { ...loadConfig({ BRIDGE_HOST: '127.0.0.1', BRIDGE_BEARER: BEARER, BRIDGE_TRACE: 'off',
      BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_BACKENDS: 'codex', CODEX_BIN: bin,
      // Codex forks only a session on the user's own Codex home; every other session here is isolated, as by default.
      BRIDGE_HOST_CONFIGURATION: 'user' }), port: 0 },
    cwd: root, quiet: true, handleSignals: false,
  })
}, 60_000)
afterEach(async () => {
  vi.stubEnv('CODEX_TANGLE_ROUTER_URL', '')
  for (const id of opened.splice(0)) await call(`/v1/sessions/${id}/close`, {})
})
afterAll(async () => {
  await bridge?.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const call = async (path: string, body?: unknown) => {
  const response = await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() as Entry }
}

const open = async (model: string, rest: Record<string, unknown> = {}, folder = 'session-') => {
  const id = `live-model-${++counter}`
  const cwd = await mkdtemp(join(root, 'work', folder))
  const created = await call('/v1/sessions', { id, model, cwd, interaction_policy: 'unattended-allow', host_configuration: 'isolated', ...rest })
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
  opened.push(id)

  const log = async () => (await readFile(join(cwd, 'codex-fixture.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Entry)
  /** Runs one turn to its end and returns what the Bridge sent as its `turn/start`. */
  const turn = async (body: Record<string, unknown> = {}): Promise<Entry> => {
    const runId = `${id}-run-${++counter}`
    const started = await call(`/v1/sessions/${id}/turns`, { message: 'hello', run_id: runId, execution_id: runId, ...body })
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300)
    await vi.waitFor(async () => { expect((await call(`/v1/runs/${runId}`)).body).toMatchObject({ terminal: true, status: 'done' }) }, { timeout: 20_000, interval: 50 })
    return (await log()).findLast((entry) => entry.method === 'turn/start')!.params
  }
  const select = async (model: string) => {
    const selected = await call(`/v1/sessions/${id}/controls`, { model })
    expect(selected.status, JSON.stringify(selected.body)).toBe(200)
  }
  const fork = async () => {
    const child = `${id}-fork`
    const forked = await call(`/v1/sessions/${id}/fork`, { id: child })
    expect(forked.status, JSON.stringify(forked.body)).toBe(201)
    opened.push(child)
  }
  const launches = async () => (await log()).filter((entry) => entry.launched)
  /** Ends the runner between turns; the thread stays in its Codex home, so the next turn continues it in a new process. */
  const loseRunner = async () => {
    const { pid, codexHome } = (await launches()).at(-1)!
    const { threadId } = (await log()).findLast((entry) => entry.method === 'turn/start')!.params
    await mkdir(join(codexHome, 'sessions'), { recursive: true })
    await writeFile(join(codexHome, 'sessions', `rollout-fixture-${threadId}.jsonl`), '')
    process.kill(pid, 'SIGKILL')
    await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow() }, { timeout: 5_000 })
  }
  return { id, turn, select, fork, launches, loseRunner }
}

/** `turn/start` has a `model` field and no `control` or `value`: Codex ignores a field it does not know. */
const named = ({ model, control, value }: Entry) => ({ model, control, value })
const only = (model: string | undefined) => ({ model, control: undefined, value: undefined })

it('names the chosen model on the first turn, and on the next', async () => {
  const session = await open(`codex/${CHOSEN}`)
  expect(named(await session.turn())).toEqual(only(CHOSEN))
  expect(named(await session.turn())).toEqual(only(CHOSEN))
}, 60_000)

it('names a model selected later on every turn after the selection', async () => {
  const session = await open(`codex/${CHOSEN}`)
  expect(named(await session.turn())).toEqual(only(CHOSEN))
  await session.select(LATER)
  expect(named(await session.turn())).toEqual(only(LATER))
  expect(named(await session.turn())).toEqual(only(LATER))
}, 60_000)

it.each([
  { which: 'the chosen model', select: false, expected: CHOSEN },
  { which: 'the model selected later', select: true, expected: LATER },
])('names $which on the first turn of a runner started again', async ({ select, expected }) => {
  const session = await open(`codex/${CHOSEN}`)
  await session.turn()
  if (select) await session.select(LATER)
  await session.loseRunner()
  expect(named(await session.turn())).toEqual(only(expected))
  expect(await session.launches()).toHaveLength(2)
}, 60_000)

it('names the current model when a turn changes the plan mode', async () => {
  const session = await open(`codex/${CHOSEN}`)
  const planning = await session.turn({ provider_options: { permissionMode: 'plan' } })
  expect(planning.collaborationMode.mode).toBe('plan')
  expect(planning.collaborationMode.settings.model).toBe(CHOSEN)
  await session.select(LATER)
  const { collaborationMode } = await session.turn()
  expect(collaborationMode.mode).toBe('default')
  expect(collaborationMode.settings.model).toBe(LATER)
}, 60_000)

it('names its own model and effort in plan mode after the session was forked', async () => {
  const session = await open(`codex/${CHOSEN}`, { host_configuration: 'user' })
  await session.turn()
  await session.fork()
  const { collaborationMode } = await session.turn({ provider_options: { permissionMode: 'plan' } })
  expect(collaborationMode.settings.model).toBe(CHOSEN)
  expect(collaborationMode.settings.reasoning_effort).toBeNull()
}, 60_000)

it('launches through the Router with the whole route as its model', async () => {
  vi.stubEnv('CODEX_TANGLE_ROUTER_URL', 'https://router.invalid/v1')
  const session = await open('codex/tangle/canary-echo')
  const turn = await session.turn()
  const [launch] = await session.launches()
  const settings = (launch!.argv as string[]).filter((_, at, argv) => argv[at - 1] === '-c')
  expect(settings).toEqual(expect.arrayContaining(['model_provider = "tangle-router"', 'model = "tangle/canary-echo"']))
  expect(settings.filter((setting) => /^model\s*=/u.test(setting))).toEqual(['model = "tangle/canary-echo"'])
  expect(named(turn)).toEqual(only('tangle/canary-echo'))
}, 60_000)

it('names no model when the session chose none', async () => {
  const session = await open('codex')
  expect(named(await session.turn())).toEqual(only(undefined))
}, 60_000)

it('launches with the chosen reasoning effort', async () => {
  const session = await open(`codex/${CHOSEN}`, { agent_profile: { name: 'effort', model: { reasoningEffort: 'high' } } })
  await session.turn()
  const [launch] = await session.launches()
  expect((launch!.argv as string[]).join(' ')).toMatch(/-c model_reasoning_effort="?high"?/u)
}, 60_000)

it('does not blame the chosen model when Codex cannot open the session', async () => {
  const { id } = await open(`codex/${CHOSEN}`, {}, 'broken-config-')
  const refused = await call(`/v1/sessions/${id}/turns`, { message: 'hello', run_id: `${id}-run`, execution_id: `${id}-run` })
  expect(refused.status, JSON.stringify(refused.body)).toBe(502)
  expect(refused.body.error.message).toContain('could not open its session')
  expect(refused.body.error.message).toContain('failed to load config')
  expect(refused.body.error.message).not.toContain(CHOSEN)
}, 60_000)
