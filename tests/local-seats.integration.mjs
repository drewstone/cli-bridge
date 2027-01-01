import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tsImport } from 'tsx/esm/api'

const { detectLocalSeats, geminiLoginState } = await tsImport('../src/local-seats.ts', import.meta.url)
const { listLocalModels } = await tsImport('../src/local-models.ts', import.meta.url)
const { loadConfig } = await tsImport('../src/config.ts', import.meta.url)
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const execute = promisify(execFile)

async function pids(path) {
  try { return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(Number) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

function exists(pid) {
  try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return false; throw error }
  // A killed process the process that adopted it has not reaped yet is a zombie: signal 0 still finds it, but it
  // is dead. A loaded gate host can leave one past the settlement wait (deploy check of 61ac32a1 on beelink1).
  if (process.platform !== 'linux') return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0])
  } catch { return false }
}

async function until(check, message) {
  const deadline = Date.now() + 3000
  while (!await check()) { assert.ok(Date.now() < deadline, message); await pause(20) }
}

for (const reader of ['inventory', 'models']) for (const abort of [false, true]) test(`${reader} stops an actual SIGTERM-ignoring tree on ${abort ? 'abort' : 'timeout'}`, {
  skip: process.platform === 'win32' ? 'POSIX process-group boundary' : false, timeout: 12_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-seat-process-'))
  const pidFile = join(root, 'owned-pids')
  const executable = join(root, 'readonly-status')
  context.after(async () => {
    for (const pid of await pids(pidFile)) if (exists(pid)) {
      const owned = await execute('ps', ['-p', String(pid), '-o', 'command='], { timeout: 1000 })
        .then(({ stdout }) => stdout.includes(executable), () => false)
      if (owned) process.kill(pid, 'SIGKILL')
    }
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(executable, `#!${process.execPath}
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
if (!process.argv.includes('--child')) spawn(process.execPath, [import.meta.filename, '--child'], { stdio: ['ignore', 'inherit', 'inherit'] });
setInterval(() => {}, 1000);
`, { mode: 0o700 })
  const config = loadConfig({ BRIDGE_BACKENDS: reader === 'models' ? 'claude' : '', BRIDGE_DATA_DIR: join(root, 'unused-state') })
  for (const name of ['claude', 'codex', 'opencode', 'kimi', 'gemini', 'pi']) config[name + 'Bin'] = join(root, 'missing-' + name)
  config.claudeBin = executable
  const controller = new AbortController()
  // The inventory's own timeout must outlast starting both real node processes: at 750 ms a loaded gate host
  // killed the parent before it spawned the child (deploy check of c853f18b on beelink2).
  const inventoryTimeout = abort ? 5000 : 2000
  const started = Date.now()
  const pending = reader === 'models' ? listLocalModels({ config, cwd: root, signal: controller.signal }) : detectLocalSeats({ config, cwd: root, env: { HOME: root, PATH: process.env.PATH }, flags: ['--setting-sources', ''], timeoutMs: inventoryTimeout, signal: controller.signal })
  // Attach the rejection observer before aborting to keep native AbortError handled.
  const outcome = pending.then((value) => ({ value }), (error) => ({ error }))
  await until(async () => (await pids(pidFile)).length === 2, 'the real readonly tree did not start')
  if (abort) controller.abort()
  let timer
  let result
  try {
    result = await Promise.race([outcome, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('native inventory did not settle after its stop condition')), 4000)
    })])
  } finally { clearTimeout(timer) }
  assert.ok(Date.now() - started < (reader === 'inventory' && !abort ? inventoryTimeout + 3750 : 4500))
  if (abort) assert.equal(result.error?.name, 'AbortError')
  else if (reader === 'models') assert.deepEqual(result.value, [])
  else assert.equal(result.value.find((seat) => seat.harness === 'claude-code').status, 'unknown')
  const owned = await pids(pidFile)
  await until(() => owned.every((pid) => !exists(pid)), 'a readonly probe PID survived inventory settlement')
})

test('an enrolled Cursor token is a Grok subscription seat only while its plan reading shows room', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-seat-grok-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'grok')
  // Grok's own whoami for the Cursor token it is handed; it names no plan, so the plan reading decides.
  await writeFile(bin, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('grok 2.0.13-fixture'); process.exit(0) }
if (process.argv.slice(2).join(' ') !== 'whoami --format json') process.exit(2)
console.log(JSON.stringify({ status: 'authenticated', isAuthenticated: !!process.env.CURSOR_API_KEY }))
`, { mode: 0o755 })
  const token = 'cursor-service-token-fixture'
  const tokenFile = join(root, 'CURSOR_SERVICE_TOKEN')
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 })
  const readingFile = join(root, 'usage-cursor.json')
  const reading = (used, extra = {}) => writeFile(readingFile, JSON.stringify({ ok: true, plan: 'Ultra', windows: [{ label: '7d auto', used }], ...extra }))
  const seat = async (env = {}) => (await detectLocalSeats({
    config: loadConfig({ BRIDGE_BACKENDS: 'cursor', GROK_BIN: bin }), harnesses: ['grok'],
    env: { PATH: process.env.PATH, HOME: root, CURSOR_API_KEY_FILE: tokenFile, ...env },
  }))[0]
  const planned = { CURSOR_PLAN_READING_FILE: readingFile }

  const unread = await seat()
  assert.equal(unread.status, 'configured', 'with no reading the token stays an API key')
  assert.equal(unread.authMode, 'api_key')
  await reading(0.44)
  const room = await seat(planned)
  assert.equal(room.status, 'authenticated')
  assert.equal(room.authMode, 'subscription')
  assert.equal(room.credential, 'plan_key')
  assert.equal(room.provider, 'cursor')
  assert.ok(!JSON.stringify(room).includes(token))
  await reading(0.95)
  assert.equal((await seat(planned)).authMode, 'api_key', 'a window past 90% may not cover the turn')
  await reading(0.44, { ok: false })
  assert.equal((await seat(planned)).authMode, 'api_key', 'a failed reading vouches for nothing')
  await reading(0.44)
  const stale = new Date(Date.now() - 2 * 60 * 60_000)
  await utimes(readingFile, stale, stale)
  assert.equal((await seat(planned)).authMode, 'api_key', 'a stale reading vouches for nothing')
})

test('Gemini native files respect explicit auth mode and keep credentials out of facts', async (context) => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-seat-gemini-'))
  context.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, '.gemini')
  await mkdir(directory, { mode: 0o700 })
  const settings = (selectedType) => writeFile(join(directory, 'settings.json'), JSON.stringify({
    security: { authentication: { selectedType } },
  }), { mode: 0o600 })
  const key = 'private-native-state-fixture'
  await settings('oauth-personal')
  assert.deepEqual(await geminiLoginState(home, { GEMINI_API_KEY: key }), { status: 'signed_out', authMode: 'unknown' })
  await settings('gemini-api-key')
  assert.deepEqual(await geminiLoginState(home, {}), { status: 'unknown', authMode: 'api_key' })
  assert.deepEqual(await geminiLoginState(home, { GEMINI_API_KEY: ' ' }), { status: 'unknown', authMode: 'api_key' })
  assert.deepEqual(await geminiLoginState(home, { GEMINI_API_KEY: key }), { status: 'configured', authMode: 'api_key' })
  await writeFile(join(directory, 'oauth_creds.json'), JSON.stringify({ refresh_token: key }), { mode: 0o600 })
  await settings('oauth-personal')
  const oauth = await geminiLoginState(home, { GEMINI_API_KEY: key })
  assert.deepEqual(oauth, { status: 'configured', authMode: 'subscription' })
  assert.ok(!JSON.stringify(oauth).includes(key))
  await settings('vertex-ai')
  assert.deepEqual(await geminiLoginState(home, { GEMINI_API_KEY: key }), { status: 'unknown', authMode: 'unknown' })
})

// The real native CLIs, named the way the Bridge itself reads them. A Beelink gate has neither on PATH; its gate command
// fetches the pinned packages (README, the seats section) and passes OPENCODE_BIN and KIMI_BIN.
const realCli = async (variable, fallback) => {
  const bin = process.env[variable] || fallback
  return execute(bin, ['--version'], { timeout: 30_000 }).then(() => bin, () => null)
}
const [realOpencode, realKimi] = await Promise.all([realCli('OPENCODE_BIN', 'opencode'), realCli('KIMI_BIN', 'kimi')])

test('plan-keyed and Kimi subscription seats reach graph admission through the real CLIs', {
  skip: realOpencode && realKimi ? false : 'needs the real OpenCode and Kimi Code CLIs (OPENCODE_BIN, KIMI_BIN)', timeout: 180_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-plan-seats-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), workspace = join(root, 'workspace'), kimiHome = join(home, '.kimi-code')
  const opencodeStore = join(home, '.local/share/opencode')
  await Promise.all([mkdir(opencodeStore, { recursive: true }), mkdir(join(kimiHome, 'credentials'), { recursive: true, mode: 0o700 }), mkdir(workspace)])
  // Fixture keys only: an inventory read sends no turn, and no key leaves this directory.
  await writeFile(join(opencodeStore, 'auth.json'), JSON.stringify({
    'zai-coding-plan': { type: 'api', key: 'fixture-plan-key' },
    deepseek: { type: 'api', key: 'fixture-api-key' },
    'minimax-coding-plan': { type: 'api', key: 'fixture-unlisted-key' },
  }), { mode: 0o600 })
  // `managed` is the managed provider's credential lines: Kimi's own OAuth login by default, or a membership key.
  // `routes` adds model lines, such as a catalog model served by the per-token fixture provider.
  const kimiConfig = (managed = ['base_url = "https://api.kimi.com/coding/v1"', 'api_key = ""', 'oauth = { storage = "file", key = "oauth/kimi-code" }'], routes = []) =>
    writeFile(join(kimiHome, 'config.toml'), [
      'default_model = "kimi-code/kimi-for-coding"',
      '[providers."managed:kimi-code"]', 'type = "kimi"', ...managed,
      '[providers.fixture-api]', 'type = "kimi"', 'base_url = "https://api.moonshot.ai/v1"', 'api_key = "fixture-kimi-api-key"',
      '[models."kimi-code/kimi-for-coding"]', 'provider = "managed:kimi-code"', 'model = "kimi-for-coding"', 'max_context_size = 262144',
      '[models."kimi-code/fixture-api-model"]', 'provider = "fixture-api"', 'model = "kimi-k2"', 'max_context_size = 262144', ...routes, '',
    ].join('\n'), { mode: 0o600 })
  await kimiConfig()
  // Inside Kimi's refresh window (300 s): a server that refreshed its catalog on start would rewrite this login.
  const login = join(kimiHome, 'credentials', 'kimi-code.json')
  const loginState = JSON.stringify({ access_token: 'fixture-kimi-access', refresh_token: 'fixture-kimi-refresh',
    expires_at: Math.floor(Date.now() / 1000) + 60, scope: '', token_type: 'Bearer', expires_in: 3600 })
  await writeFile(login, loginState, { mode: 0o600 })
  const missing = Object.fromEntries(['CLAUDE', 'CODEX', 'GEMINI', 'GROK', 'PI'].map((name) => [`${name}_BIN`, join(root, `missing-${name.toLowerCase()}`)]))
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'), BRIDGE_DATA_DIR: join(root, 'bridge'),
    // OpenCode answers from its bundled catalog, so the result does not depend on models.dev.
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_BIN: realOpencode, KIMI_BIN: realKimi, ...missing }
  const facts = ({ provider, status, authMode, credential, source }) => ({ provider, status, authMode, credential, source })
  const inventory = async () => {
    const { stdout } = await execute(process.execPath, [resolve('bin/cli-bridge.mjs'), '--seats', '--json'], { cwd: workspace, env, timeout: 60_000 })
    assert.ok(!stdout.includes('fixture-'), 'seat inventory carries no credential')
    return JSON.parse(stdout)
  }

  const seats = await inventory()
  assert.deepEqual(seats.filter((seat) => seat.harness === 'opencode').map(facts), [
    { provider: 'deepseek', status: 'configured', authMode: 'api_key', credential: undefined, source: 'native_store' },
    // A plan-like name outside the plan-keyed table stays a per-token API key, and a provider outside the routed
    // seed (src/opencode-models.ts) has no `/v1/models` route, so it is not a usable seat.
    { provider: 'minimax-coding-plan', status: 'unknown', authMode: 'api_key', credential: undefined, source: 'native_store' },
    // No `opencode` credential is stored, so OpenCode's keyless free tier is a usable seat beside the keys.
    { provider: 'opencode', status: 'authenticated', authMode: 'free', credential: undefined, source: 'native_catalog' },
    { provider: 'zai-coding-plan', status: 'authenticated', authMode: 'subscription', credential: 'plan_key', source: 'native_catalog' },
  ])
  assert.deepEqual(seats.filter((seat) => seat.harness === 'kimi-code').map(facts),
    [{ provider: 'moonshot', status: 'authenticated', authMode: 'subscription', credential: undefined, source: 'native_status' }])

  // The graph runner's own admission input: listLocalModels under the default subscription-only policy.
  const entry = pathToFileURL(resolve('index.mjs')).href
  const catalog = async (backends) => {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', `
      const { listLocalModels, loadConfig } = await import(${JSON.stringify(entry)})
      const config = loadConfig({ ...process.env, BRIDGE_BACKENDS: ${JSON.stringify(backends)}, BRIDGE_SUBSCRIPTIONS_ONLY: '1' })
      console.log(JSON.stringify(await listLocalModels({ cwd: process.cwd(), config })))`], { cwd: workspace, env, timeout: 120_000 })
    assert.ok(!stdout.includes('fixture-'), 'model catalog carries no credential')
    return new Map(JSON.parse(stdout).map((row) => [row.id, row]))
  }
  let models = await catalog('opencode,kimi')
  const admitted = (id) => {
    const row = models.get(id)
    assert.ok(row, `the catalog lists ${id}`)
    return row.authentication.status === 'authenticated' && row.authentication.authMode === 'subscription' ? row.provider : false
  }
  assert.equal(admitted('opencode/zai-coding-plan/glm-5.3'), 'zai-coding-plan')
  assert.equal(models.get('opencode/zai-coding-plan/glm-5.3').authentication.credential, 'plan_key')
  assert.equal(admitted('kimi-code/kimi-for-coding'), 'moonshot')
  assert.equal(admitted('opencode/deepseek/deepseek-v4-pro'), false)
  // An alias that Kimi's own config does not route through its managed subscription is not admitted.
  assert.equal(admitted('kimi-code/kimi-k2.6'), false)
  assert.equal(await readFile(login, 'utf8'), loginState, 'reading the Kimi seat refreshes no token')

  // Kimi's own status, not a stored file, decides the login: without a token it is signed out.
  await rm(login)
  const kimiSeat = async () => (await inventory()).filter((seat) => seat.harness === 'kimi-code').map(facts)
  const signedOut = [{ provider: null, status: 'signed_out', authMode: 'unknown', credential: undefined, source: 'native_status' }]
  assert.deepEqual(await kimiSeat(), signedOut)

  // A Kimi Code membership key on the plan's own coding endpoint is the plan's credential. Kimi serves turns with it
  // while its managed login still reads unauthenticated; its provider listing tells it apart from the OAuth provider's
  // empty key, for which /api/v1/config also reports has_api_key.
  await kimiConfig(['base_url = "https://api.kimi.com/coding/v1/"', 'api_key = "fixture-kimi-plan-key"'],
    ['[models."kimi-code/kimi-k2.6"]', 'provider = "fixture-api"', 'model = "kimi-k2.6"', 'max_context_size = 262144'])
  assert.deepEqual(await kimiSeat(),
    [{ provider: 'moonshot', status: 'authenticated', authMode: 'subscription', credential: 'plan_key', source: 'native_status' }])
  models = await catalog('kimi')
  assert.equal(admitted('kimi-code/kimi-for-coding'), 'moonshot', JSON.stringify(models.get('kimi-code/kimi-for-coding')))
  assert.equal(models.get('kimi-code/kimi-for-coding').authentication.credential, 'plan_key')
  // A Moonshot platform key bills per token and stays refused beside an admitted plan key.
  assert.equal(admitted('kimi-code/kimi-k2.6'), false)
  await kimiConfig(['base_url = "https://api.kimi.ai/coding/v1"', 'api_key = "fixture-kimi-plan-key"'])
  assert.deepEqual(await kimiSeat(),
    [{ provider: 'moonshot', status: 'authenticated', authMode: 'subscription', credential: 'plan_key', source: 'native_status' }])
  // Kimi refuses a provider holding both a key and its OAuth table, so that pair is no seat.
  await kimiConfig(['base_url = "https://api.kimi.com/coding/v1"', 'api_key = "fixture-kimi-plan-key"', 'oauth = { storage = "file", key = "oauth/kimi-code" }'])
  assert.deepEqual(await kimiSeat(), signedOut)
  // The same key on a Moonshot platform endpoint is per-token spend, not the membership.
  await kimiConfig(['base_url = "https://api.moonshot.ai/v1"', 'api_key = "fixture-kimi-plan-key"'])
  assert.deepEqual(await kimiSeat(), signedOut)
})

// A stored OpenCode credential for a provider the Bridge routes no model for: `/v1/models` lists no
// `<provider>/<model>` row, so `--seats` must not read it as a usable seat beside the routed providers.
test('a stored OpenCode credential outside the routed providers is not a usable seat', { timeout: 30_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-unrouted-seat-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await Promise.all([mkdir(join(home, '.local/share/opencode'), { recursive: true }), mkdir(workspace)])
  // Fixture keys only: an inventory read sends no turn, and no key leaves this directory.
  await writeFile(join(home, '.local/share/opencode/auth.json'), JSON.stringify({
    deepseek: { type: 'api', key: 'fixture-routed-key' },
    openrouter: { type: 'api', key: 'fixture-unrouted-key' },
  }), { mode: 0o600 })
  // A stand-in OpenCode: the inventory needs only its read-only answers, and its credential list has to succeed.
  const opencode = join(root, 'opencode')
  await writeFile(opencode, `#!${process.execPath}
if (process.argv.includes('debug')) process.stdout.write('{}')
else if (process.argv.includes('models')) process.stdout.write('')
else process.stdout.write('0 credentials\\n')
`, { mode: 0o700 })
  const missing = Object.fromEntries(['CLAUDE', 'CODEX', 'KIMI', 'GEMINI', 'GROK', 'PI'].map((name) => [`${name}_BIN`, join(root, `missing-${name.toLowerCase()}`)]))
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    BRIDGE_DATA_DIR: join(root, 'bridge'), OPENCODE_BIN: opencode, ...missing }
  const { stdout } = await execute(process.execPath, [resolve('bin/cli-bridge.mjs'), '--seats', '--json'], { cwd: workspace, env, timeout: 30_000 })
  assert.ok(!stdout.includes('fixture-'), 'seat inventory carries no credential')
  assert.deepEqual(JSON.parse(stdout).filter((seat) => seat.harness === 'opencode')
    .map(({ provider, status, authMode, source, fix }) => ({ provider, status, authMode, source, fix })), [
    { provider: 'deepseek', status: 'configured', authMode: 'api_key', source: 'native_store', fix: undefined },
    { provider: 'openrouter', status: 'unknown', authMode: 'api_key', source: 'native_store', fix: undefined },
  ])
})

// The two first-run machines a stranger brings: OpenCode with no login at all (its free tier needs none), and a Tangle
// Sandbox whose OpenCode configuration declares a Router endpoint and reads its key from the environment.
test('keyless OpenCode and a provider OpenCode\'s own config declares are usable seats, listed models and a bare start', {
  skip: realOpencode ? false : 'needs the real OpenCode CLI (OPENCODE_BIN)', timeout: 240_000,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-first-run-seats-'))
  let bridge
  context.after(async () => {
    if (bridge && bridge.exitCode === null && bridge.signalCode === null) { bridge.kill('SIGKILL'); await once(bridge, 'exit') }
    await rm(root, { recursive: true, force: true })
  })
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(workspace)])
  const missing = Object.fromEntries(['CLAUDE', 'CODEX', 'KIMI', 'GEMINI', 'GROK', 'PI'].map((name) => [`${name}_BIN`, join(root, `missing-${name.toLowerCase()}`)]))
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'), BRIDGE_DATA_DIR: join(root, 'bridge'),
    BRIDGE_TRACE: 'off', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_BIN: realOpencode, ...missing }
  const facts = ({ provider, status, authMode, credential, source, defaultModel }) => ({ provider, status, authMode, credential, source, defaultModel })
  const inventory = async () => {
    const { stdout } = await execute(process.execPath, [resolve('bin/cli-bridge.mjs'), '--seats', '--json'], { cwd: workspace, env, timeout: 60_000 })
    assert.ok(!stdout.includes('fixture-key'), 'seat inventory carries no credential')
    return JSON.parse(stdout)
  }
  const entry = pathToFileURL(resolve('index.mjs')).href
  const catalog = async () => {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', `
      const { listLocalModels, loadConfig } = await import(${JSON.stringify(entry)})
      console.log(JSON.stringify(await listLocalModels({ cwd: process.cwd(), config: loadConfig({ ...process.env, BRIDGE_BACKENDS: 'opencode' }) })))`],
    { cwd: workspace, env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 })
    assert.ok(!stdout.includes('fixture-key'), 'model catalog carries no credential')
    return JSON.parse(stdout)
  }
  const free = { provider: 'opencode', status: 'authenticated', authMode: 'free', credential: undefined, source: 'native_catalog', defaultModel: undefined }

  // No login, no configuration: OpenCode's free tier is a usable seat, defaulting to the model OpenCode starts a turn on,
  // and a missing runner names its install command.
  let seats = await inventory()
  assert.deepEqual(seats.filter((seat) => seat.harness === 'opencode').map(facts), [{ ...free, defaultModel: 'opencode/big-pickle' }])
  assert.equal(seats.find((seat) => seat.harness === 'codex').fix, 'npm install --global @openai/codex')
  let models = await catalog()
  const freeRows = models.filter((row) => row.id.startsWith('opencode/opencode/'))
  assert.ok(freeRows.length, `the catalog lists OpenCode's free models: ${models.map((row) => row.id).join(', ')}`)
  for (const row of freeRows) assert.deepEqual([row.provider, row.authentication.status, row.authentication.authMode], ['opencode', 'authenticated', 'free'], row.id)
  assert.deepEqual(freeRows.filter((row) => row.default).map((row) => row.id), ['opencode/opencode/big-pickle'], 'the start model is the one default')

  // A bare start serves the runner that answers without a login step.
  const port = await new Promise((accept) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => accept(port)) }) })
  bridge = spawn(process.execPath, [resolve('bin/cli-bridge.mjs')], { cwd: workspace, env: { ...env, BRIDGE_HOST: '127.0.0.1', BRIDGE_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  bridge.stdout.on('data', (chunk) => { output += chunk })
  bridge.stderr.on('data', (chunk) => { output += chunk })
  const deadline = Date.now() + 60_000
  while (!output.includes(`listening on http://127.0.0.1:${port}`)) {
    assert.ok(bridge.exitCode === null && Date.now() < deadline, `the bare Bridge did not start: ${output}`)
    await pause(100)
  }
  assert.match(output, /signed-in runners: opencode\n/u)
  assert.deepEqual((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).backends.map((backend) => backend.name), ['opencode'])
  bridge.kill('SIGTERM')
  await once(bridge, 'exit')

  // A Sandbox-style configuration: a declared OpenAI-compatible endpoint whose key comes from the environment. It bills
  // that endpoint, so it is configured with an API key, never free, though its catalog rows carry no price.
  await mkdir(join(home, '.config/opencode'), { recursive: true })
  await writeFile(join(home, '.config/opencode/opencode.json'), JSON.stringify({
    provider: { 'fixture-compat': { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:FIXTURE_MODEL_KEY}', baseURL: 'https://127.0.0.1:9/v1' },
      models: { 'fixture/model': {} } } },
    model: 'fixture-compat/fixture/model',
  }))
  env.FIXTURE_MODEL_KEY = 'fixture-key'
  seats = await inventory()
  assert.deepEqual(seats.filter((seat) => seat.harness === 'opencode').map(facts), [
    { provider: 'fixture-compat', status: 'configured', authMode: 'api_key', credential: undefined, source: 'native_store', defaultModel: 'fixture-compat/fixture/model' },
    free,
  ])
  models = await catalog()
  const declared = models.find((row) => row.id === 'opencode/fixture-compat/fixture/model')
  assert.ok(declared, `the catalog lists the declared provider's model: ${models.map((row) => row.id).join(', ')}`)
  assert.deepEqual([declared.provider, declared.authentication.status, declared.authentication.authMode, declared.default],
    ['fixture-compat', 'configured', 'api_key', true])
  assert.deepEqual(models.filter((row) => row.default).map((row) => row.id), [declared.id], 'the configured route is the one default')
})

// A first-run client discovers routes with a bounded GET /v1/models (Braid: 10 s); a fresh listing took 5 to 11 s in a
// Tangle Sandbox. The Bridge answers from its last listing until the native state it was read from changes.
test('the model listing is reused until a runner is installed or signs in', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-listing-'))
  const home = join(root, 'home'), bin = join(root, 'bin'), workspace = join(root, 'workspace'), calls = join(root, 'claude-calls')
  await Promise.all([home, bin, workspace].map((path) => mkdir(path, { recursive: true })))
  const port = await new Promise((accept) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => accept(port)) }) })
  const bridge = spawn(process.execPath, [resolve('bin/cli-bridge.mjs')], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'], env: {
    HOME: home, PATH: [bin, dirname(process.execPath)].join(delimiter), BRIDGE_BACKENDS: 'claude', BRIDGE_HOST: '127.0.0.1',
    BRIDGE_PORT: String(port), BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_TRACE: 'off' } })
  let output = ''
  bridge.stdout.on('data', (chunk) => { output += chunk })
  bridge.stderr.on('data', (chunk) => { output += chunk })
  const listing = async () => (await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json()).data
  const reads = async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  try {
    const deadline = Date.now() + 30_000
    while (!output.includes(`listening on http://127.0.0.1:${port}`)) {
      assert.ok(bridge.exitCode === null && Date.now() < deadline, `the Bridge did not start: ${output}`)
      await pause(100)
    }
    assert.deepEqual(await listing(), [], 'no Claude Code installed, no routes')

    // Installing the runner adds an entry to a PATH directory: the next listing reads it.
    await writeFile(join(bin, 'claude'), `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case " $* " in
  *' --version '*) echo '2.1.0 (Claude Code)' ;;
  *' auth status '*) if [ -f "$HOME/.claude/.credentials.json" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
        else echo '{"loggedIn":false}'; exit 1; fi ;;
  *) exit 64 ;;
esac
`, { mode: 0o755 })
    const installed = await listing()
    assert.ok(installed.length, 'the installed runner is listed')
    assert.ok(installed.every((row) => row.authentication.status === 'signed_out'), JSON.stringify(installed.map((row) => row.authentication)))
    const afterInstall = await reads()
    assert.ok(afterInstall.some((line) => line.includes('auth status')), afterInstall.join(' | '))

    assert.deepEqual(await listing(), installed, 'an unchanged host gets the same listing')
    assert.deepEqual(await reads(), afterInstall, 'an unchanged host starts no native read')

    // Signing in writes the runner's credential file: the next listing reads it.
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(join(home, '.claude/.credentials.json'), '{}', { mode: 0o600 })
    const signedIn = await listing()
    assert.deepEqual(signedIn.map((row) => row.id), installed.map((row) => row.id))
    assert.ok(signedIn.every((row) => row.authentication.status === 'authenticated' && row.authentication.authMode === 'subscription'),
      JSON.stringify(signedIn.map((row) => row.authentication)))
  } finally {
    bridge.kill('SIGTERM')
    if (bridge.exitCode === null) await once(bridge, 'exit')
    await rm(root, { recursive: true, force: true })
  }
})

// A new machine's first model listing and seat inventory, through the real Bridge process and the real OpenCode CLI.
// Every OpenCode process costs 0.4 to 0.8 s for `--version` and 0.8 to 2.6 s for a read, whatever it prints (1.19.6,
// Tangle Sandbox, 2026-12-15), so what a first-run client waits for is how many it starts and how many rounds they run
// in. The listing took seven processes in three rounds after the first request (5.7 to 6.8 s after `/health`) and the
// inventory four in three; and with a runner not installed no listing was kept, so the next request probed again.
//
// OpenCode runs behind a wrapper that appends one line when a process starts and one when it ends; the test appends
// its own requests and responses to the same file, so the order of the lines is the order things happened in.

/** A fresh home, and the environment of a machine that has OpenCode and no other runner. */
async function newMachine(context) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-first-listing-'))
  let bridge
  context.after(async () => {
    if (bridge && bridge.exitCode === null && bridge.signalCode === null) { bridge.kill('SIGKILL'); await once(bridge, 'exit') }
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = join(root, 'home'), workspace = join(root, 'workspace'), trace = join(root, 'trace'), opencode = join(root, 'opencode-traced')
  // npm installed the Bridge, so its cache directory is in the home already; the plugin install adds nothing beside it.
  await Promise.all([mkdir(join(home, '.npm'), { recursive: true }), mkdir(workspace)])
  await writeFile(opencode, `#!/bin/sh
echo "start $$ $*" >> '${trace}'
'${realOpencode}' "$@"
code=$?
echo "end $$ $*" >> '${trace}'
exit $code
`, { mode: 0o755 })
  const missing = Object.fromEntries(['CLAUDE', 'CODEX', 'KIMI', 'GEMINI', 'GROK', 'PI'].map((name) => [`${name}_BIN`, join(root, `missing-${name.toLowerCase()}`)]))
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'), BRIDGE_DATA_DIR: join(root, 'bridge'),
    BRIDGE_TRACE: 'off', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_BIN: opencode, ...missing }
  /** The trace so far: `{ event, id, args }` per line, the test's own marks with `event: 'mark'`. */
  const lines = () => (existsSync(trace) ? readFileSync(trace, 'utf8') : '').split('\n').filter(Boolean).map((line) => {
    const [event, id, ...args] = line.split(' ')
    return { event, id, args: args.join(' ') }
  })
  const launch = (port) => {
    bridge = spawn(process.execPath, [resolve('bin/cli-bridge.mjs')], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, BRIDGE_HOST: '127.0.0.1', BRIDGE_PORT: String(port), BRIDGE_BACKENDS: 'claude,codex,opencode,pi' } })
    let output = ''
    bridge.stdout.on('data', (chunk) => { output += chunk })
    bridge.stderr.on('data', (chunk) => { output += chunk })
    return { bridge, output: () => output }
  }
  return { workspace, env, lines, launch, mark: (name) => appendFileSync(trace, `mark ${name}\n`) }
}

/** As Braid starts it: the `cli-bridge` command, these four backends, then `/health` until it answers. Resolves its URL. */
async function startBridge(launch) {
  const port = await new Promise((accept) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => accept(port)) }) })
  const { bridge, output } = launch(port)
  const url = `http://127.0.0.1:${port}`
  for (const deadline = Date.now() + 60_000; ;) {
    assert.ok(bridge.exitCode === null && Date.now() < deadline, `the Bridge did not answer /health: ${output()}`)
    if (await fetch(`${url}/health`).then((response) => response.ok, () => false)) break
    await pause(50)
  }
  return url
}

/** OpenCode's reads in `lines` (every process but `--version`), and those that started after another had ended. */
function rounds(lines) {
  const reads = lines.filter(({ event, args }) => event !== 'mark' && args !== '--version')
  const firstEnd = reads.findIndex(({ event }) => event === 'end')
  return {
    reads: reads.filter(({ event }) => event === 'start').map(({ args }) => args).sort(),
    startedAfterAnotherEnded: reads.filter(({ event }, at) => event === 'start' && firstEnd >= 0 && at > firstEnd).map(({ args }) => args),
  }
}

test('a new machine\'s first listing is read at Bridge start in one round of OpenCode processes, and reused', {
  skip: realOpencode ? false : 'needs the real OpenCode CLI (OPENCODE_BIN)', timeout: 180_000,
}, async (context) => {
  const { launch, lines, mark } = await newMachine(context)
  const url = await startBridge(launch)

  // No client has asked for the listing yet.
  const isRead = ({ event, args }) => event === 'start' && args !== '--version'
  for (const deadline = Date.now() + 15_000; !lines().some(isRead) && Date.now() < deadline;) await pause(50)
  const readBeforeAnyRequest = lines().some(isRead)

  mark('request-1')
  const first = await (await fetch(`${url}/v1/models`)).text()
  mark('response-1')
  const firstListing = rounds(lines().slice(0, lines().findIndex(({ id }) => id === 'response-1')))

  mark('request-2')
  const second = await (await fetch(`${url}/v1/models`)).text()
  mark('response-2')
  const after = lines()
  const waited = after.slice(after.findIndex(({ id }) => id === 'request-2'), after.findIndex(({ id }) => id === 'response-2'))

  assert.deepEqual({
    readBeforeAnyRequest,
    ...firstListing,
    // The second request is answered from the first listing: no OpenCode process ends while it waits.
    secondWaitedFor: waited.filter(({ event }) => event === 'end').map(({ args }) => args),
    secondIsTheFirst: second === first,
  }, {
    readBeforeAnyRequest: true,
    reads: ['auth list --pure', 'debug config --pure', 'models', 'models --verbose --pure'],
    startedAfterAnotherEnded: [],
    secondWaitedFor: [],
    secondIsTheFirst: true,
  })

  // The listing itself: OpenCode's free models, usable without a login, and the one a turn starts on as the default.
  const models = JSON.parse(first).data
  assert.ok(models.length && models.every((row) => row.id.startsWith('opencode/opencode/')), `only OpenCode's own tier is listed: ${models.map((row) => row.id).join(', ')}`)
  for (const row of models) assert.deepEqual([row.provider, row.authentication.status, row.authentication.authMode], ['opencode', 'authenticated', 'free'], row.id)
  assert.deepEqual(models.filter((row) => row.default).map((row) => row.id), ['opencode/opencode/big-pickle'])
})

test('a new machine\'s seat inventory reads OpenCode in one round', {
  skip: realOpencode ? false : 'needs the real OpenCode CLI (OPENCODE_BIN)', timeout: 120_000,
}, async (context) => {
  const { workspace, env, lines } = await newMachine(context)
  const { stdout } = await execute(process.execPath, [resolve('bin/cli-bridge.mjs'), '--seats', '--json'], { cwd: workspace, env, timeout: 90_000 })
  assert.deepEqual(JSON.parse(stdout).filter((seat) => seat.harness === 'opencode').map(({ provider, status, authMode, defaultModel }) => ({ provider, status, authMode, defaultModel })),
    [{ provider: 'opencode', status: 'authenticated', authMode: 'free', defaultModel: 'opencode/big-pickle' }])
  assert.deepEqual(rounds(lines()), { reads: ['auth list --pure', 'debug config --pure', 'models --verbose --pure'], startedAfterAnotherEnded: [] })
})

test('a new machine\'s Bridge answers the seat inventory itself, from the listing\'s OpenCode reads', {
  skip: realOpencode ? false : 'needs the real OpenCode CLI (OPENCODE_BIN)', timeout: 180_000,
}, async (context) => {
  const { workspace, env, launch, lines, mark } = await newMachine(context)
  const url = await startBridge(launch)
  // A client's first run asks for both at once.
  const [models, seats] = await Promise.all([fetch(`${url}/v1/models`), fetch(`${url}/v1/seats`)])
  const [listing, body] = [await models.text(), await seats.text()]
  mark('answered')
  const untilAnswered = lines().slice(0, lines().findIndex(({ id }) => id === 'answered'))
  // The command in the same home and directory prints the rows the route must answer with.
  const { stdout } = await execute(process.execPath, [resolve('bin/cli-bridge.mjs'), '--seats', '--json'], { cwd: workspace, env, timeout: 90_000 })
  assert.deepEqual({
    listing: models.status,
    status: seats.status,
    seats: seats.ok ? JSON.parse(body) : body,
    // Every OpenCode read the Bridge started for the two answers: the listing's four, and none for the seats.
    ...rounds(untilAnswered),
  }, {
    listing: 200,
    status: 200,
    seats: JSON.parse(stdout),
    reads: ['auth list --pure', 'debug config --pure', 'models', 'models --verbose --pure'],
    startedAfterAnotherEnded: [],
  }, listing.slice(0, 200))
})

test('a new machine\'s Bridge starts the listing\'s OpenCode reads before its server has loaded, and a start that fails leaves none running', {
  skip: realOpencode ? false : 'needs the real OpenCode CLI (OPENCODE_BIN)', timeout: 120_000,
}, async (context) => {
  const { launch, lines } = await newMachine(context)
  // Another listener holds the port, so this Bridge loads its server and fails where it would have begun to listen:
  // every OpenCode process in the trace started before then.
  const holder = createServer().listen(0, '127.0.0.1')
  await once(holder, 'listening')
  context.after(() => new Promise((closed) => holder.close(closed)))
  const { bridge, output } = launch(holder.address().port)
  const [code] = await once(bridge, 'exit')
  const started = lines().filter(({ event }) => event === 'start')
  const running = (id) => { try { process.kill(Number(id), 0); return true } catch { return false } }
  assert.deepEqual({
    code,
    started: started.map(({ args }) => args).sort(),
    stillRunning: started.filter(({ id }) => running(id)).map(({ args }) => args),
  }, {
    code: 1,
    // The reads share the host's cores with the server's load, so a host with fewer than eight starts none ahead.
    started: availableParallelism() >= 8 ? ['auth list --pure', 'debug config --pure', 'models', 'models --verbose --pure'] : [],
    stillRunning: [],
  }, output())
})
