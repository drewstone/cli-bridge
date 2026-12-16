// deploy-check: full run only. Its real OpenCode probes (10 s each) and live Z.ai and free routes outlast their bounds on
// a loaded Beelink gate: deploy checks of 4d91429 and 5fd1903 aborted at 45 s, and of b6a30750 refused subscription_unverified.
/** Real OpenCode SQLite and Linux filesystem jail; no provider or model is called. */
import { Database } from '../src/sessions/sqlite.js'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { OpencodeBackend } from '../src/backends/opencode.js'
import { continueTurn, newRunnerWatch } from '../src/backends/runner-continuation.js'
import { opencodeDatabaseEnv } from '../src/backends/opencode-database.js'
import { openCodeCodingPlanLaunch, opencodePlanParentEnv } from '../src/backends/opencode-coding-plan.js'
import { pinProtectedOpenCodeTurn } from '../src/backends/profile-support.js'
import type { ChatRequest } from '../src/backends/types.js'
import { loadConfig } from '../src/config.js'
import { hostSpawner } from '../src/executors/host.js'
import { terminateSpawned } from '../src/executors/process-tree.js'
import { LinuxBwrapJail } from '../src/jail/index.js'
import { createNativeCatalog } from '../src/native-catalog.js'
import type { SessionRecord } from '../src/sessions/store.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const enabled = existsSync(BIN) && new LinuxBwrapJail().isAvailable() && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'
const freeModel = process.env.CLI_BRIDGE_LIVE_MODEL

describe.skipIf(!enabled)('parallel jailed OpenCode databases', () => {
  let root: string, cwd: string
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-database-real-')))
    cwd = join(root, 'work')
    await mkdir(cwd)
  })
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }) })

  function request(id: string): ChatRequest {
    return {
      cwd, session_id: id, model: 'opencode', messages: [],
      jailSpec: { projectDir: cwd, root: join(cwd, '.agent-home'), readConfine: true,
        backend: 'bwrap', network: 'none', fallback: 'deny' },
    }
  }

  async function query(req: ChatRequest, sql: string, session: SessionRecord | null = null, legacy = false) {
    const binding: NodeJS.ProcessEnv = legacy ? {} : opencodeDatabaseEnv(req, session)
    const spawned = await hostSpawner(BIN, ['db', sql, '--format', 'json'], {
      cwd, jail: req.jailSpec!, stdio: ['ignore', 'pipe', 'pipe'],
      nativeStore: 'opencode', sessionId: req.session_id!,
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CHANNEL_DB: '1',
        ...binding },
    })
    const result = await processResult(spawned)
    const file = binding.OPENCODE_DB
    expect(spawned.effectiveNativeStore).toEqual(file ? {
      harness: 'opencode', root: dirname(file), basis: 'host-jail', database: basename(file),
    } : undefined)
    return result
  }

  async function processResult(spawned: Awaited<ReturnType<typeof hostSpawner>>) {
    let stdout = '', stderr = ''
    spawned.child.stdout!.on('data', (chunk) => { stdout += chunk })
    spawned.child.stderr!.on('data', (chunk) => { stderr += chunk })
    const timeout = setTimeout(() => { void terminateSpawned(spawned) }, 60_000)
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        spawned.child.once('error', reject)
        spawned.child.once('close', resolve)
      })
      return { code, stdout, stderr }
    } finally {
      clearTimeout(timeout)
      await terminateSpawned(spawned)
      spawned.release()
    }
  }

  it.skipIf(!freeModel)('admits the real free catalog before the first jailed session database exists', async () => {
    const req = { ...request('cold-admission'), model: `opencode/${freeModel}` }
    const isolated = join(root, 'status')
    await mkdir(isolated)
    const database = opencodeDatabaseEnv(req, null)
    const env = {
      HOME: isolated, PATH: process.env.PATH, LANG: 'C.UTF-8',
      XDG_DATA_HOME: join(isolated, 'data'), XDG_CONFIG_HOME: join(isolated, 'config'),
      XDG_CACHE_HOME: join(isolated, 'cache'), OPENCODE_DISABLE_AUTOUPDATE: '1', ...database,
    }
    const config = loadConfig({
      BRIDGE_BACKENDS: 'opencode', BRIDGE_SUBSCRIPTIONS_ONLY: '1', OPENCODE_BIN: BIN,
      BRIDGE_DATA_DIR: join(isolated, 'bridge'),
    })
    expect(existsSync(req.jailSpec!.root)).toBe(false)
    await createNativeCatalog(config).admit(req, 'opencode', AbortSignal.timeout(30_000))
    await expect(req.subscriptionAdmission!.check({ cwd, model: req.model, env, executor: 'host' }))
      .rejects.toThrow('pin both primary and auxiliary work')
    pinProtectedOpenCodeTurn(req, freeModel!, env)
    await req.subscriptionAdmission!.check({ cwd, model: req.model, env, executor: 'host' })
    req.subscriptionAdmission!.require()
    expect(existsSync(req.jailSpec!.root)).toBe(false)
    const started = await query(req, 'CREATE TABLE bridge_cold_admitted (value TEXT)')
    expect(started.code, started.stderr).toBe(0)
    expect(existsSync(database.OPENCODE_DB!)).toBe(true)
  }, 90_000)

  it('admits the native Z.ai Coding Plan only at the exact protected endpoint', async ({ onTestFinished }) => {
    const isolated = join(root, 'zai-plan-admission')
    const data = join(isolated, 'data', 'opencode'), configHome = join(isolated, 'config', 'opencode')
    await Promise.all([mkdir(data, { recursive: true }), mkdir(configHome, { recursive: true })])
    await writeFile(join(data, 'auth.json'), JSON.stringify({ 'zai-coding-plan': { type: 'api', key: 'test-plan-credential' },
      zai: { type: 'api', key: 'test-metered-credential' } }), { mode: 0o600 })
    const nativeModel = 'zai-coding-plan/glm-5.3-flash'
    const req = { ...request('zai-admission'), model: `opencode/${nativeModel}` }
    const env = {
      HOME: isolated, PATH: process.env.PATH, LANG: 'C.UTF-8',
      XDG_DATA_HOME: join(isolated, 'data'), XDG_CONFIG_HOME: join(isolated, 'config'),
      XDG_CACHE_HOME: join(isolated, 'cache'), OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    }
    const sessionHome = join(isolated, 'session-data'), sessionData = join(sessionHome, 'opencode')
    await mkdir(sessionData, { recursive: true })
    const childEnv = { ...env, XDG_DATA_HOME: sessionHome }
    vi.stubEnv('XDG_DATA_HOME', env.XDG_DATA_HOME)
    onTestFinished(() => { vi.unstubAllEnvs() })
    const config = loadConfig({ BRIDGE_BACKENDS: 'opencode', BRIDGE_SUBSCRIPTIONS_ONLY: '1', OPENCODE_BIN: BIN, BRIDGE_DATA_DIR: join(isolated, 'bridge') })
    const catalog = createNativeCatalog(config)
    // Every check() below reuses this signal; on a loaded gate host the rounds together passed 45 s.
    await catalog.admit(req, 'opencode', AbortSignal.timeout(150_000))
    const check = (environment: NodeJS.ProcessEnv) => req.subscriptionAdmission!.check({ cwd, model: req.model, env: environment, executor: 'host' })
    await expect(check(childEnv)).rejects.toThrow('pin both primary and auxiliary work')
    pinProtectedOpenCodeTurn(req, nativeModel, childEnv)
    await rename(join(data, 'auth.json'), join(sessionData, 'auth.json'))
    await expect(check(childEnv)).rejects.toMatchObject({ code: 'subscription_required', providerDispatch: 'not_started' })
    await rename(join(sessionData, 'auth.json'), join(data, 'auth.json'))
    await check(childEnv)
    req.subscriptionAdmission!.require()
    await expect(check({ ...childEnv, ZAI_API_KEY: 'per-token-test-override' })).rejects.toThrow('native credential and exact endpoint')
    const isolatedEnv = opencodePlanParentEnv(req, nativeModel, { ...env, ZAI_API_KEY: 'test-zai-env', OPENAI_API_KEY: 'test-openai-env' })
    expect(isolatedEnv).not.toHaveProperty('ZAI_API_KEY')
    expect(isolatedEnv).not.toHaveProperty('OPENAI_API_KEY')
    expect(isolatedEnv.XDG_DATA_HOME).toBe(env.XDG_DATA_HOME)
    req.jailSpec = { ...req.jailSpec!, network: 'relay', vendorHosts: ['api.z.ai'], passThroughHosts: ['api.z.ai:443'],
      authSources: [{ source: data, jailRel: '.local/share/opencode', mode: 'seed-writable', only: ['auth.json'] },
        { source: configHome, jailRel: '.config/opencode', mode: 'seed-writable' }] }
    const launch = await openCodeCodingPlanLaunch(req, nativeModel, childEnv)
    expect(launch).toBeDefined()
    if (!launch) throw new Error('Coding Plan did not produce a protected launch')
    try {
      expect(launch.env).toHaveProperty('XDG_DATA_HOME', sessionHome)
      expect(launch.jail.authSources).toEqual([])
      expect(launch.jail.vendorHosts).toEqual([])
      expect(launch.jail.passThroughHosts).toEqual([])
      const { code, stdout, stderr } = await processResult(await hostSpawner(BIN, ['debug', 'config', '--pure'],
        { cwd, jail: launch.jail, stdio: ['ignore', 'pipe', 'pipe'], env: launch.env }))
      expect(code, stderr).toBe(0)
      expect(stdout.includes('test-plan-credential') || stdout.includes('test-metered-credential')).toBe(false)
      const native = JSON.parse(stdout)
      expect(native.model).toBe(nativeModel)
      expect(native.enabled_providers).toEqual(['zai-coding-plan'])
      expect(existsSync(join(launch.jail.root, '.local/share/opencode/auth.json'))).toBe(false)
      const { baseURL } = native.provider['zai-coding-plan'].options
      expect(baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
      // Debug config redacts credentials. Make the real jailed client use its own scoped config.
      const probe = `const { baseURL, apiKey } = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider['zai-coding-plan'].options;
        fetch(baseURL + '/chat/completions', { method: 'POST',
          headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'different-model' }), signal: AbortSignal.timeout(5000) })
          .then(response => { process.stdout.write(String(response.status)); return response.body?.cancel() })
          .catch(() => { process.exitCode = 1 })`
      const wrongModel = await processResult(await hostSpawner(process.execPath, ['--eval', probe],
        { cwd, jail: launch.jail, stdio: ['ignore', 'pipe', 'pipe'], env: launch.env }))
      expect(wrongModel.code, wrongModel.stderr).toBe(0)
      expect(wrongModel.stdout).toBe('403')
    } finally { await launch.close() }
    await writeFile(join(configHome, 'opencode.json'), JSON.stringify({
      provider: { 'zai-coding-plan': { options: { baseURL: 'https://api.z.ai/api/paas/v4' } } },
    }))
    await expect(check(childEnv)).rejects.toMatchObject({ code: 'subscription_required', providerDispatch: 'not_started' })
  }, 180_000)

  it('opens a session database in a fresh jail with no provider data mount', async () => {
    const req = request('cold-plan-database')
    const jailRoot = join(cwd, '.cold-plan-home')
    req.jailSpec = { ...req.jailSpec!, root: jailRoot, authSources: [] }
    const probe = await query(req, 'SELECT 1 AS ready')
    expect(probe.code, probe.stderr).toBe(0)
    expect(JSON.parse(probe.stdout)).toEqual([{ ready: 1 }])
    const database = opencodeDatabaseEnv(req, null).OPENCODE_DB!
    expect(existsSync(database)).toBe(true)
  })

  it('initializes cold session databases concurrently, retains each one, and leaves the legacy native store intact', async () => {
    const a = request('node/a'), b = request('node?a')
    const initialized = await Promise.all([a, b].map((req) => query(req, 'CREATE TABLE bridge_probe (value TEXT)')))
    for (const result of initialized) expect(result.code, result.stderr).toBe(0)
    const dbA = opencodeDatabaseEnv(a, null).OPENCODE_DB!, dbB = opencodeDatabaseEnv(b, null).OPENCODE_DB!
    expect(dbA).not.toBe(dbB)
    expect(existsSync(dbA)).toBe(true)
    expect(existsSync(dbB)).toBe(true)
    // Previously retained per-session files must keep their native resume path.
    const priorDir = join(a.jailSpec!.root, '.local', 'share', 'opencode')
    await mkdir(priorDir, { recursive: true })
    const priorDb = join(priorDir, basename(dbA))
    await rename(dbA, priorDb)
    expect(opencodeDatabaseEnv(a, null).OPENCODE_DB).toBe(priorDb)
    const inserts = await Promise.all([query(a, "INSERT INTO bridge_probe VALUES ('a')"), query(b, "INSERT INTO bridge_probe VALUES ('b')")])
    for (const result of inserts) expect(result.code, result.stderr).toBe(0)
    const resumed: SessionRecord = { externalId: a.session_id!, internalId: 'existing-native-id', backend: 'opencode',
      cwd, turns: 1, createdAt: 1, lastUsedAt: 1, metadata: {} }
    // Observe real jailed launches without a model call. The external id can
    // come from the stored record, or only from the interrupted graph request.
    const stateDir = join(root, 'series')
    const checkResume = async (req: ChatRequest, record: SessionRecord | null, file?: string) => {
      const turn = { ...req, messages: [{ role: 'user' as const, content: 'Resume' }] }
      if (record || !file) delete turn.session_id
      const series = record?.externalId ?? turn.session_id
      const backend = new OpencodeBackend({
        bin: BIN, timeoutMs: 60_000, stateDir,
        spawner: (bin, args, opts) => {
          expect(opts.env?.OPENCODE_DB).toBe(file)
          expect(opts.env?.OPENCODE_RUNTIME_ID).toBe(file ? series!.replace(/[^A-Za-z0-9_.-]/g, '-') : undefined)
          if (file) expect(dirname(opts.env!.XDG_DATA_HOME!)).toBe(stateDir)
          return hostSpawner(bin, args, opts)
        },
      })
      const signal = AbortSignal.timeout(10_000)
      const runner = record
        ? backend.runRunner(turn, record, signal, newRunnerWatch())
        : continueTurn(backend, turn, null, {
            reason: 'runner_exit', pid: 1, exit: 'SIGKILL', nativeSessionId: 'ses_interrupted', openTools: new Map(),
          }, signal)
      for await (const event of runner) {
        if (event.continuation) continue
        expect(event.runner?.pid).toBeGreaterThan(0)
        expect(event.effective_native_store).toEqual(file ? {
          harness: 'opencode', basis: 'host-jail', root: dirname(file), database: basename(file),
        } : undefined)
        return
      }
      throw new Error('OpenCode did not report its runner')
    }
    await checkResume(a, resumed, priorDb)
    await checkResume(b, { ...resumed, externalId: b.session_id! }, dbB)
    await checkResume(a, null, priorDb)
    await checkResume(b, null, dbB)
    const read = await query(a, 'SELECT value FROM bridge_probe', resumed)
    expect(read.code, read.stderr).toBe(0)
    expect(JSON.parse(read.stdout)).toEqual([{ value: 'a' }])

    const old = request('legacy-session')
    const oldSession = { ...resumed, externalId: old.session_id! }
    const seeded = await query(old, 'CREATE TABLE bridge_legacy (value TEXT)', null, true)
    expect(seeded.code, seeded.stderr).toBe(0)
    expect(opencodeDatabaseEnv(old, oldSession).OPENCODE_DB).toBeUndefined()
    await checkResume(old, null)
    const legacyDatabase = join(cwd, '.agent-home', '.local', 'share', 'opencode', 'opencode.db')
    const lock = new Database(legacyDatabase)
    try {
      lock.exec('BEGIN IMMEDIATE')
      // A real default-store writer reproduces SQLITE_BUSY, while distinct native sessions
      // keep their bounded parallelism. There is no retry of unknown native tool effects.
      const [blocked, ...isolated] = await Promise.all([
        query(old, "INSERT INTO bridge_legacy VALUES ('blocked')", oldSession),
        query(a, "INSERT INTO bridge_probe VALUES ('continued-a')", resumed),
        query(b, "INSERT INTO bridge_probe VALUES ('continued-b')"),
      ])
      expect(blocked!.code).not.toBe(0)
      expect(blocked!.stderr).toMatch(/locked|SQLITE_BUSY/i)
      for (const result of isolated) expect(result.code, result.stderr).toBe(0)
    } finally { lock.exec('ROLLBACK'); lock.close() }
    const retained = await query(a, 'SELECT value FROM bridge_probe ORDER BY rowid', resumed)
    expect(retained.code, retained.stderr).toBe(0)
    expect(JSON.parse(retained.stdout)).toEqual([{ value: 'a' }, { value: 'continued-a' }])
    const legacyRead = await query(old, 'SELECT value FROM bridge_legacy', oldSession)
    expect(legacyRead.code, legacyRead.stderr).toBe(0)
    expect(JSON.parse(legacyRead.stdout)).toEqual([])
  }, 180_000)
})
