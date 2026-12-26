import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

const execute = promisify(execFile)
const repo = resolve(import.meta.dirname, '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const nativeHarnesses = { claude: 'claude-code', codex: 'codex', opencode: 'opencode', kimi: 'kimi-code', gemini: 'gemini', grok: 'grok', pi: 'pi' }
const command = (program, args, cwd) => execute(program, args, { cwd, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 })

/** A free port below the range the system hands to connections and to port 0, so none of those takes it before the binary does. */
const freePort = async () => {
  for (;;) {
    const listener = createServer()
    const port = randomInt(20_000, 32_000)
    if (!await new Promise((accept) => listener.once('error', () => accept(false)).listen(port, '127.0.0.1', () => accept(true)))) continue
    await new Promise((accept) => listener.close(accept))
    return port
  }
}

/** Resolves with the binary's stdout once it prints its listening line; rejects when it exits first. */
const listening = (child, port, diagnostics) => new Promise((accept, reject) => {
  const timer = setTimeout(() => reject(new Error(`packed binary did not become ready: ${diagnostics()}`)), 30_000)
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk
    if (output.includes(`[cli-bridge] listening on http://127.0.0.1:${port}`)) { clearTimeout(timer); accept(output) }
  })
  child.once('error', (error) => { clearTimeout(timer); reject(error) })
  child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`packed binary exited ${code}: ${diagnostics()}`)) })
})

test('packed production install embeds isolated HTTP services and runs the existing binary', { timeout: 300_000 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'cli-bridge-package-'))
  let binary
  let binaryExit
  context.after(async () => {
    if (binary && binary.exitCode === null && binary.signalCode === null) {
      binary.kill('SIGKILL')
      await binaryExit
    }
    await rm(root, { recursive: true, force: true })
  })
  const source = join(root, 'source')
  await mkdir(source)
  await command('git', ['archive', '--format=tar', '--output', join(root, 'source.tar'), 'HEAD'], repo)
  await command('tar', ['-xf', join(root, 'source.tar'), '-C', source], repo)
  // The pack carries the compiled tree, built from this commit with the repository's compiler.
  await symlink(join(repo, 'node_modules'), join(source, 'node_modules'))
  await command(process.execPath, ['scripts/build.mjs'], source)
  const packed = JSON.parse((await command(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', root], source)).stdout)[0]
  await writeFile(join(root, 'package.json'), '{"private":true,"type":"module"}\n')
  await command(npm, ['install', '--omit=dev', '--no-audit', '--no-fund', '--package-lock=false', join(root, packed.filename)], root)
  const manifest = JSON.parse(await readFile(join(root, 'node_modules/@tangle-network/cli-bridge/package.json'), 'utf8'))
  assert.equal(packed.name, '@tangle-network/cli-bridge')
  assert.equal(manifest.repository.url, 'git+https://github.com/drewstone/cli-bridge.git', 'npm provenance binds this exact repository')
  assert.ok(packed.files.some((file) => file.path === manifest.bin['cli-bridge'].replace(/^\.\//, '')), 'the binary ships in the tarball')
  for (const file of ['dist/server.js', 'dist/local-seats.js', 'dist/opencode-reads.js', 'dist/sessions/durable-writer-worker.js',
    'dist/runtime/single-instance.js', 'dist/interactive/pty-host.py', 'dist/backends/opencode-serve-socket.mjs']) {
    assert.ok(packed.files.some((entry) => entry.path === file), `${file} ships in the tarball`)
  }
  // A packed install starts from compiled JavaScript: no TypeScript compiler, and no native SQLite addon, is installed.
  for (const name of ['tsx', 'esbuild', '@esbuild', 'better-sqlite3']) {
    assert.equal(existsSync(join(root, 'node_modules', name)), false, `${name} is not installed with the package`)
  }
  await writeFile(join(root, 'consumer.mts'), `
    import { loadConfig, localBackends, startServer, listLocalModels, type LocalModelOptions, type ModelEntry, type BridgeServer } from '@tangle-network/cli-bridge';
    import { detectLocalSeats, type LocalSeat } from '@tangle-network/cli-bridge/native-seats';
    import { assertOpenCodePublicFreeModel, isNativeOpenCodeFreeModel, openCodeCatalogModelIsFree, readOpenCodeCatalogModel } from '@tangle-network/cli-bridge/opencode-native-catalog';
    import { HubClient } from '@tangle-network/hub-sdk';
    const config = { ...loadConfig({ BRIDGE_DATA_DIR: './state', BRIDGE_BACKENDS: '' }), port: 0 };
    const run = async (): Promise<BridgeServer> => startServer({ config, cwd: process.cwd(), handleSignals: false, quiet: true,
      hub: { client: new HubClient({ baseUrl: 'http://127.0.0.1:1', authHeaders: () => ({}) }), hash: JSON.stringify,
        serverForGrant: (_token: string) => ({ transport: 'stdio', command: process.execPath }) },
    });
    void run;
    const seats: Promise<LocalSeat[]> = detectLocalSeats({ config });
    void seats;
    const zeroPrice: boolean = openCodeCatalogModelIsFree(readOpenCodeCatalogModel('', 'opencode', 'example'));
    void zeroPrice;
    const quote: (model: string, signal?: AbortSignal) => Promise<void> = assertOpenCodePublicFreeModel;
    void quote;
    void isNativeOpenCodeFreeModel;
    const options: LocalModelOptions = { config, cwd: process.cwd() };
    const catalog: Promise<ModelEntry[]> = listLocalModels(options);
    void catalog;
    const model: ModelEntry = { id: 'codex/native', object: 'model', backend: 'codex', provider: 'openai', authentication: { status: 'unknown', authMode: 'unknown', source: 'native_status' } };
    void model;
    const localDrivers: readonly { name: string; harness: string; kind: 'native' | 'acp' | 'one-shot' | 'droid' | 'exo' | 'openclaw' | 'prime' }[] = localBackends;
    void localDrivers;
  `)
  await command(join(repo, 'node_modules/.bin/tsc'), ['--noEmit', '--strict', '--skipLibCheck', 'false',
    '--module', 'nodenext', '--moduleResolution', 'nodenext', '--target', 'es2022',
    '--types', 'node', '--typeRoots', join(repo, 'node_modules/@types'), 'consumer.mts'], root)
  await writeFile(join(root, 'consumer.mjs'), `
    import assert from 'node:assert/strict';
    import { randomBytes } from 'node:crypto';
    import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
    import { createServer } from 'node:net';
    import { once } from 'node:events';
    import { join } from 'node:path';
    import { loadConfig, startServer, detectLocalSeats as rootSeatProbe, listLocalModels } from '@tangle-network/cli-bridge';
    import { detectLocalSeats } from '@tangle-network/cli-bridge/native-seats';
    import { isNativeOpenCodeFreeModel, OPENCODE_PUBLIC_CHAT_ENDPOINT, openCodeCatalogModelIsFree, readOpenCodeCatalogModel } from '@tangle-network/cli-bridge/opencode-native-catalog';
    import { HubClient } from '@tangle-network/hub-sdk';
    const bearer = randomBytes(32).toString('hex');
    const model = 'opencode/example';
    const catalog = (cost) => model + '\\n' + JSON.stringify({ cost }, null, 2) + '\\n';
    const free = (output) => openCodeCatalogModelIsFree(readOpenCodeCatalogModel(output, 'opencode', 'example'));
    const zero = catalog({ input: 0, output: 0, cache: { read: 0, write: 0 } });
    assert.equal(free(zero), true);
    assert.equal(free(catalog({ input: 0, output: 0, cache: { read: 0.01 } })), false);
    assert.equal(free(catalog({ input: 0, output: 0, highContext: { input: 1 } })), false);
    assert.equal(free(zero + zero), false);
    const route = { id: 'example', providerID: 'opencode', status: 'active', headers: {}, options: {},
      cost: { input: 0, output: 0 },
      api: { id: 'example', npm: '@ai-sdk/openai-compatible', url: OPENCODE_PUBLIC_CHAT_ENDPOINT } };
    assert.equal(isNativeOpenCodeFreeModel(route, 'example'), true);
    assert.equal(isNativeOpenCodeFreeModel({ ...route, status: 'deprecated' }, 'example'), false);
    assert.equal(isNativeOpenCodeFreeModel({ ...route, api: { ...route.api, url: 'https://example.test' } }, 'example'), false);
    const events = ['SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection'];
    const before = events.map((event) => process.listeners(event));
    const open = (directory, port = 0) => startServer({ config: { ...loadConfig({
      BRIDGE_DATA_DIR: directory, BRIDGE_BACKENDS: '', BRIDGE_BEARER: bearer,
      BRIDGE_TRACE: 'off', BRIDGE_ASYNC_DURABLE_WRITES: 'true',
    }), port }, handleSignals: false, quiet: true });
    const directory = join(process.cwd(), 'state');
    const base = loadConfig({ BRIDGE_DATA_DIR: directory, BRIDGE_BACKENDS: '', BRIDGE_TRACE: 'off' });
    const missingConfig = { ...base };
    const nativeHarnesses = ${JSON.stringify(nativeHarnesses)};
    for (const name of Object.keys(nativeHarnesses)) missingConfig[name + 'Bin'] = join(process.cwd(), 'not-installed-' + name);
    const missing = await detectLocalSeats({ config: missingConfig, env: { HOME: join(process.cwd(), 'missing-home'), PATH: process.env.PATH }, flags: ['--setting-sources', ''] });
    assert.deepEqual(missing.map((seat) => seat.harness).sort(), Object.values(nativeHarnesses).sort());
    assert.ok(missing.every((seat) => seat.status === 'missing' && seat.authMode === 'unknown'));
    assert.equal(existsSync(directory), false);
    const localModels = await listLocalModels({ config: { ...missingConfig, backends: new Set(Object.keys(nativeHarnesses)) } });
    assert.deepEqual(localModels, []);
    assert.equal(existsSync(directory), false);
    await assert.rejects(listLocalModels({ config: missingConfig, signal: AbortSignal.abort() }), { name: 'AbortError' });
    const nativeCodexHome = join(process.cwd(), 'codex-login-check');
    mkdirSync(nativeCodexHome, { mode: 0o700 });
    process.env.CODEX_HOME = nativeCodexHome;
    delete process.env.CODEX_API_KEY; delete process.env.CODEX_ACCESS_TOKEN; delete process.env.OPENAI_API_KEY;
    const native = await rootSeatProbe({ config: { ...missingConfig, codexBin: process.env.PACKAGE_NATIVE_CODEX } });
    assert.deepEqual(native.find((seat) => seat.harness === 'codex'), {
      harness: 'codex', provider: null, status: 'signed_out', authMode: 'unknown', source: 'native_status', fix: 'codex login',
    });
    await assert.rejects(startServer({ config: { ...base, host: '0.0.0.0' }, handleSignals: false }), /BRIDGE_BEARER/);
    assert.equal(existsSync(directory), false);
    const partialDirectory = join(process.cwd(), 'partial');
    await assert.rejects(startServer({ config: { ...base, dataDir: partialDirectory,
      port: 0, asyncDurableWrites: true, backends: new Set(['sandbox']) },
      handleSignals: false, quiet: true }), /sandbox backend enabled/);
    assert.equal(existsSync(join(partialDirectory, '.cli-bridge-data-directory.pid')), false);
    const recoveredPartial = await open(partialDirectory);
    await recoveredPartial.close();
    const invalidListenerDirectory = join(process.cwd(), 'invalid-listener');
    await assert.rejects(startServer({ config: { ...base, port: 0, bearer,
      dataDir: invalidListenerDirectory, host: String.fromCharCode(0), asyncDurableWrites: true },
      handleSignals: false, quiet: true }));
    assert.equal(existsSync(join(invalidListenerDirectory, '.cli-bridge-data-directory.pid')), false);
    const recoveredListener = await open(invalidListenerDirectory);
    await recoveredListener.close();
    const mutable = { ...loadConfig({ BRIDGE_DATA_DIR: join(process.cwd(), 'mutable'),
      BRIDGE_BACKENDS: '', BRIDGE_BEARER: bearer, BRIDGE_ASYNC_DURABLE_WRITES: 'true', BRIDGE_TRACE: 'off' }), port: 0 };
    const starting = startServer({ config: mutable, handleSignals: false, quiet: true });
    mutable.host = '0.0.0.0'; mutable.bearer = null; mutable.backends.add('sandbox');
    const captured = await starting;
    try {
      assert.equal(new URL(captured.url).hostname, '127.0.0.1');
      assert.equal((await fetch(captured.url + '/v1/models')).status, 401);
    } finally { await captured.close(); }
    const embeddedHub = await startServer({ config: { ...base, port: 0, bearer,
      dataDir: join(process.cwd(), 'embedded-hub') }, handleSignals: false, quiet: true,
      hub: { client: new HubClient({ baseUrl: 'http://127.0.0.1:1', authHeaders: () => ({}) }),
        hash: JSON.stringify, serverForGrant: () => { throw new Error('No connection requested'); } },
    });
    try {
      assert.equal((await fetch(embeddedHub.url + '/hub/mcp/grants/invalid/tools')).status, 403);
      assert.equal((await fetch(embeddedHub.url + '/v1/models')).status, 401);
      assert.equal((await fetch(embeddedHub.url + '/v1/models', { headers: { authorization: 'Bearer ' + bearer } })).status, 200);
    } finally { await embeddedHub.close(); }
    await assert.rejects(fetch(embeddedHub.url + '/hub/mcp/grants/invalid/tools'));
    const first = await open(directory);
    const sibling = await open(join(process.cwd(), 'sibling'));
    try {
      assert.equal(new URL(first.url).hostname, '127.0.0.1');
      assert.notEqual(first.url, sibling.url);
      assert.equal(statSync(directory).mode & 0o777, 0o700);
      // No backend was enabled or invoked: the listener is live and readiness is degraded.
      const health = await fetch(first.url + '/health');
      assert.equal(health.status, 503);
      assert.deepEqual((await health.json()).backends, []);
      assert.equal((await fetch(first.url + '/v1/models')).status, 401);
      assert.equal((await fetch(first.url + '/v1/models', { headers: { authorization:
        'Bearer ' + (bearer[0] === 'a' ? 'b' : 'a') + bearer.slice(1) } })).status, 401);
      assert.equal((await fetch(first.url + '/v1/models', { headers: { authorization: 'Bearer ' + bearer } })).status, 200);
      await first.close();
      await first.close();
      await assert.rejects(fetch(first.url + '/health'));
      assert.equal((await fetch(sibling.url + '/health')).status, 503);
      assert.equal(existsSync(join(directory, '.cli-bridge-data-directory.pid')), false);
      const reopened = await open(directory);
      await reopened.close();
      const occupied = createServer();
      occupied.listen(0, '127.0.0.1');
      await once(occupied, 'listening');
      const refusedDirectory = join(process.cwd(), 'refused');
      try {
        await assert.rejects(open(refusedDirectory, occupied.address().port), { code: 'EADDRINUSE' });
        assert.equal(existsSync(join(refusedDirectory, '.cli-bridge-data-directory.pid')), false);
        const recovered = await open(refusedDirectory);
        await recovered.close();
      } finally { await new Promise((resolve) => occupied.close(resolve)); }
      assert.deepEqual(events.map((event) => process.listeners(event)), before);
    } finally { await first.close(); await sibling.close(); }
    process.stdout.write('packed embedding PASS\\n');
  `)
  const embedded = await execute(process.execPath, [join(root, 'consumer.mjs')], {
    cwd: root, timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, PACKAGE_NATIVE_CODEX: join(repo, 'node_modules/.bin/codex') },
  })
  assert.equal(embedded.stdout.trim(), 'packed embedding PASS')
  // node:sqlite's load-time experimental warning would print into every embedding application's stderr on Node 22.
  assert.doesNotMatch(embedded.stderr, /SQLite is an experimental feature/u)

  const port = await freePort()
  const state = join(root, 'standalone')
  const inventory = await execute(process.execPath, [join(root, 'node_modules/@tangle-network/cli-bridge', manifest.bin['cli-bridge']), '--seats', '--json'], {
    cwd: root, timeout: 30_000, maxBuffer: 65536,
    env: { ...process.env, BRIDGE_DATA_DIR: state, ...Object.fromEntries(
      Object.keys(nativeHarnesses).map((name) => [name.toUpperCase() + '_BIN', join(root, 'missing-' + name)]),
    ) },
  })
  const seats = JSON.parse(inventory.stdout)
  assert.deepEqual(seats.map((seat) => seat.harness).sort(), Object.values(nativeHarnesses).sort())
  assert.ok(seats.every((seat) => seat.status === 'missing'))
  const child = spawn(process.execPath, [join(root, 'node_modules/@tangle-network/cli-bridge', manifest.bin['cli-bridge'])], {
    cwd: root, env: { ...process.env, BRIDGE_DATA_DIR: state, BRIDGE_BACKENDS: '',
      BRIDGE_PORT: String(port), BRIDGE_HOST: '127.0.0.1', BRIDGE_TRACE: 'off',
      BRIDGE_ASYNC_DURABLE_WRITES: 'true' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let diagnostics = ''
  child.stderr.on('data', (chunk) => { diagnostics += chunk })
  const exited = once(child, 'exit')
  binary = child
  binaryExit = exited
  await listening(child, port, () => diagnostics)
  const health = await fetch(`http://127.0.0.1:${port}/health`)
  assert.equal(health.status, 503)
  assert.deepEqual((await health.json()).backends, [])
  child.kill('SIGTERM')
  assert.deepEqual(await exited, [0, null], diagnostics)

  const packedBinary = join(root, 'node_modules/@tangle-network/cli-bridge', manifest.bin['cli-bridge'])
  const version = await execute(process.execPath, [packedBinary, '--version'], { cwd: root, timeout: 30_000 })
  assert.equal(version.stdout.trim(), manifest.version)

  // With BRIDGE_BACKENDS unset, the binary serves the runners whose own login reads signed in. Nothing here is
  // installed except a Claude Code stand-in that answers its login query, so the default must be that one runner.
  const bareEnv = { ...process.env, HOME: join(root, 'bare-home'), BRIDGE_DATA_DIR: join(root, 'bare'),
    BRIDGE_PORT: String(port), BRIDGE_HOST: '127.0.0.1', BRIDGE_TRACE: 'off', BRIDGE_ASYNC_DURABLE_WRITES: 'true',
    ...Object.fromEntries(Object.keys(nativeHarnesses).map((name) => [name.toUpperCase() + '_BIN', join(root, 'missing-' + name)])) }
  for (const name of Object.keys(bareEnv)) if (/^(BRIDGE_BACKENDS|SANDBOX_API_|ANTHROPIC_|CLAUDE_)/u.test(name)) delete bareEnv[name]
  await mkdir(bareEnv.HOME)
  const refused = await execute(process.execPath, [packedBinary], { cwd: root, timeout: 60_000, env: bareEnv }).then(
    () => assert.fail('a bare start with no signed-in runner must not serve'), (error) => error)
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /no signed-in runner/u)
  assert.match(refused.stderr, /run: cli-bridge --seats/u)
  assert.doesNotMatch(refused.stderr, /sandbox/u)

  const signedIn = join(root, 'signed-in-claude')
  await writeFile(signedIn, `#!/bin/sh\nprintf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'\n`, { mode: 0o755 })
  const bare = spawn(process.execPath, [packedBinary], { cwd: root, env: { ...bareEnv, CLAUDE_BIN: signedIn }, stdio: ['ignore', 'pipe', 'pipe'] })
  let bareDiagnostics = ''
  bare.stderr.on('data', (chunk) => { bareDiagnostics += chunk })
  const bareExited = once(bare, 'exit')
  binary = bare
  binaryExit = bareExited
  const announced = await listening(bare, port, () => bareDiagnostics)
  assert.match(announced, /signed-in runners: claude\n/u)
  const served = await (await fetch(`http://127.0.0.1:${port}/health`)).json()
  // /health names the registered harness; BRIDGE_BACKENDS and the announced line use the backend name.
  assert.deepEqual(served.backends.map((backend) => backend.name), ['claude-code'])
  bare.kill('SIGTERM')
  assert.deepEqual(await bareExited, [0, null], bareDiagnostics)
})
