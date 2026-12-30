// Real-codex integration: CodexBackend + hostSpawner + the pinned codex binary
// against a loopback fake Router. Records only request shape facts, never header values.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { tsImport } from 'tsx/esm/api'

const { closedNetwork, inBox } = await tsImport('./closed-network.ts', import.meta.url)
const { CodexBackend } = await tsImport('../src/backends/codex.ts', import.meta.url)
const { confirmedExecReport, publicCodexStderr } = await tsImport('../src/backends/codex-diagnostics.ts', import.meta.url)
const { BoundedDiagnosticBuffer } = await tsImport('../src/backends/diagnostic-buffer.ts', import.meta.url)
const { hostSpawner } = await tsImport('../src/executors/host.ts', import.meta.url)
const { hostRequestJail } = await tsImport('../src/jail/host-request.ts', import.meta.url)
const { LinuxBwrapJail } = await tsImport('../src/jail/linux-bwrap.ts', import.meta.url)
const { detectLocalSeats } = await tsImport('../src/local-seats.ts', import.meta.url)
const { loadConfig } = await tsImport('../src/config.ts', import.meta.url)
const { ensurePrivateDataDirectory } = await tsImport('../src/runtime/single-instance.ts', import.meta.url)
const nativeCodex = resolve('node_modules/.bin/codex')

const seen = []
const commands = []
const results = new Map()
let reportModel = false
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    let parsed = {}
    try { parsed = JSON.parse(body) } catch {}
    const auth = req.headers.authorization
    const tools = parsed.tools?.map((tool) => tool.name || tool.type)
    seen.push({ method: req.method, url: req.url, auth: auth === `Bearer ${process.env.TANGLE_API_KEY}` ? 'router-key' : 'other', model: parsed.model ?? null, tools })
    if (!req.url?.endsWith('/responses')) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(reportModel && { 'openai-model': parsed.model }) })
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    event('response.created', { response: { id: 'resp_probe' } })
    for (const item of parsed.input ?? []) {
      if (item.type === 'function_call_output') results.set(item.call_id, item.output)
    }
    if (commands.length) {
      commands.splice(0).forEach((cmd, i) => event('response.output_item.done', { item: {
        type: 'function_call', id: 'command_' + i, call_id: 'probe_' + i, name: 'exec_command', arguments: JSON.stringify({ cmd }),
      } }))
    } else {
      // A live session passes on the text as it streams, so send the delta as the Responses API does.
      const message = { type: 'message', role: 'assistant', id: 'msg_probe' }
      event('response.output_item.added', { output_index: 0, item: { ...message, content: [] } })
      event('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: 'pong' })
      event('response.output_item.done', { output_index: 0, item: { ...message, content: [{ type: 'output_text', text: 'pong' }] } })
    }
    event('response.completed', { response: { id: 'resp_probe', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
    res.end()
  })
})

closedNetwork(import.meta.url, test)

test('codex Router mode dials the Router responses API with the full slug', { skip: !inBox, timeout: 120_000 }, async (t) => {
  t.after(() => { server.close() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const savedRouterUrl = process.env.CODEX_TANGLE_ROUTER_URL
  const savedKey = process.env.TANGLE_API_KEY
  const savedHome = process.env.CODEX_HOME
  // Codex gives commands a private /dev. The suite's TMPDIR can live in /dev/shm.
  const root = ensurePrivateDataDirectory(join(homedir(), '.cache', 'cli-bridge-native-conformance'))
  const home = await mkdtemp(join(root, 'bridge-codex-router-'))
  process.env.CODEX_HOME = home
  process.env.CODEX_TANGLE_ROUTER_URL = `http://127.0.0.1:${server.address().port}/v1`
  process.env.TANGLE_API_KEY = 'test-tangle-key'
  t.after(() => {
    if (savedRouterUrl === undefined) delete process.env.CODEX_TANGLE_ROUTER_URL
    else process.env.CODEX_TANGLE_ROUTER_URL = savedRouterUrl
    if (savedKey === undefined) delete process.env.TANGLE_API_KEY
    else process.env.TANGLE_API_KEY = savedKey
    if (savedHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = savedHome
    return rm(home, { recursive: true, force: true })
  })

  const diagnostic = new BoundedDiagnosticBuffer()
  const spawner = Object.assign(async (...args) => {
    const spawned = await hostSpawner(...args)
    if (reportModel) spawned.child.stderr?.on('data', chunk => diagnostic.append(chunk))
    return spawned
  }, hostSpawner)
  const backend = new CodexBackend({ bin: nativeCodex, timeoutMs: 60_000, spawner })
  let thread
  for (const model of ['codex/zai/glm-5.3', 'codex/openai/gpt-5.5']) {
    reportModel = model === 'codex/openai/gpt-5.5'
    const deltas = []
    for await (const delta of backend.chat({ model, messages: [{ role: 'user', content: 'say pong' }] }, null, AbortSignal.timeout(60_000))) deltas.push(delta)
    assert.equal(deltas.find((d) => d.finish_reason)?.finish_reason, 'stop', `${model} turn must finish stop`)
    assert.ok(deltas.map((d) => d.content ?? '').join('').includes('pong'), `${model} turn must answer pong`)
    assert.deepEqual(deltas.flatMap(d => d.provider_models ?? []), reportModel ? ['openai/gpt-5.5'] : [])
    if (reportModel) thread = deltas.find(d => d.internal_session_id)?.internal_session_id
  }
  reportModel = false
  const dials = seen.filter((row) => row.url?.endsWith('/responses'))
  assert.deepEqual(dials.map(({ method, url, auth }) => ({ method, url, auth })), [
    { method: 'POST', url: '/v1/responses', auth: 'router-key' },
    { method: 'POST', url: '/v1/responses', auth: 'router-key' },
  ])
  assert.deepEqual(dials.map((row) => row.model), ['zai/glm-5.3', 'openai/gpt-5.5'])
  assert.ok(seen.every((row) => row.auth === 'router-key'), 'every request to the Router must carry the TANGLE_API_KEY bearer')

  seen.length = 0
  await assert.rejects(
    async () => {
      for await (const delta of backend.chat({ model: 'codex/glm-5.3', messages: [{ role: 'user', content: 'say pong' }] }, null, AbortSignal.timeout(60_000))) void delta
    },
    (error) => error.code === 'not_configured',
    'a bare model must be refused not_configured',
  )
  assert.equal(seen.length, 0, 'no request may leave for a refused route')
  assert.ok(thread)
  const report = confirmedExecReport(diagnostic, thread)
  assert.equal(report?.model, 'openai/gpt-5.5')
  assert.equal(confirmedExecReport(diagnostic, 'other'), undefined)
  const logs = diagnostic.render()
  for (const extra of [logs.trimEnd(), logs + logs.replaceAll(report.turn, 'another-turn'), logs + 'x'.repeat(65536)]) {
    const buffer = new BoundedDiagnosticBuffer()
    buffer.append(extra)
    assert.equal(confirmedExecReport(buffer, thread), undefined)
    assert.ok(!publicCodexStderr(buffer).includes(report.turn))
  }
  const resumed = []
  for await (const delta of backend.chat({ model: 'codex/openai/gpt-5.5', messages: [{ role: 'user', content: 'again' }] },
    { backend: 'codex', internalId: thread, externalId: 'model-check', metadata: {} }, AbortSignal.timeout(60_000))) resumed.push(delta)
  assert.equal(resumed.find(d => d.finish_reason)?.finish_reason, 'stop')
  assert.equal(resumed.find(d => d.internal_session_id)?.internal_session_id, thread)
  assert.deepEqual(resumed.flatMap(d => d.provider_models ?? []), [])
  seen.length = 0

  assert.ok(new LinuxBwrapJail().isAvailable(), 'the Bridge\'s own jail must open inside the box')
  await t.test('a confined read-only plan can read the base and rejects Git publication before Git runs', async () => {
    const cwd = join(home, 'work')
    const remote = join(home, 'base.git')
    await mkdir(cwd)
    // The box shows no history of this checkout, so the base is one commit of its own.
    const source = join(home, 'source')
    await mkdir(source)
    await copyFile('package.json', join(source, 'package.json'))
    const git = (...args) => execFileSync('git', ['-C', source, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args])
    git('init', '--quiet')
    git('add', 'package.json')
    git('commit', '--quiet', '-m', 'base')
    execFileSync('git', ['clone', '--quiet', '--no-local', '--bare', source, remote])
    const base = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const config = join(home, 'gitconfig')
    execFileSync('git', ['config', '--file', config, 'url.' + remote + '.insteadOf', 'https://github.com/example/repo.git'])
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      // This rule must not enter the confined turn from the operator's home.
      await mkdir(join(home, 'rules'))
      await writeFile(join(home, 'rules', 'private.rules'), 'prefix_rule(pattern=["git"], decision="forbidden")\n')
      const req = {
        cwd, model: 'codex/openai/gpt-5.5', messages: [{ role: 'user', content: 'inspect base' }],
        agent_profile: { name: 'plan', tags: ['reader'], tools: { websearch: false, webfetch: false },
          permissions: { edit: 'deny', write: 'deny', apply_patch: 'deny', bash: {
            'git commit *': 'deny', 'git push *': 'deny',
            'bash *': 'deny', 'sh *': 'deny', 'dash *': 'deny', 'zsh *': 'deny',
          } } },
      }
      req.jailSpec = hostRequestJail(req, 'codex', {
        BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_BACKEND: 'bwrap', BRIDGE_JAIL_NETWORK: 'none',
        BRIDGE_JAIL_RW_PATHS: remote, BRIDGE_JAIL_RW_PROFILE_TAG: 'writer',
      })
      req.jailSpec.hostLoopbackPorts = [server.address().port]
      assert.deepEqual(req.jailSpec.extraReadablePaths, [remote])
      assert.ok(!req.jailSpec.extraWritablePaths)
      const require = createRequire(import.meta.url)
      const vendor = createRequire(require.resolve('@openai/codex/package.json')).resolve('@openai/codex-linux-' + process.arch + '/package.json')
      const bin = join(dirname(vendor), 'vendor', process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl', 'bin', 'codex')
      const confined = new CodexBackend({ bin, timeoutMs: 60_000, spawner: hostSpawner })
      // Literal Git arguments remain readable. An opaque shell script is itself a denied command.
      const denied = /rejected|forbidden|denied by policy/i
      const readOnly = /permission denied|read-only file system|operation not permitted/i
      // The native policy treats a quoted command name as a shell script. Exercise the socket itself.
      await writeFile(join(cwd, 'check-network.cjs'), `
        require('node:net').connect(${server.address().port}, '127.0.0.1')
          .on('connect', () => process.exit(9))
          .on('error', e => console.log('child', e.code))
      `)
      await writeFile(join(cwd, 'tool-output.cjs'), `
        console.error(new Date().toISOString(), ' INFO turn{thread.id=' + process.env.CODEX_THREAD_ID +
          ' turn.id=fake model=openai/gpt-5.5}: codex_core::session: server reported model openai/gpt-5.5 (matches requested model)')
      `)
      const probes = [
        ['git ls-remote --get-url https://github.com/example/repo.git', /\/base\.git/],
        [`git --git-dir="${remote}" rev-parse --verify "${base}^{commit}"`, new RegExp(`^${base}$`, 'm')],
        [`git --git-dir="${remote}" show ${base}:package.json`, /"name": "@tangle-network\/cli-bridge"/],
        ['git commit --dry-run', denied],
        ['git push --dry-run', denied],
        ['git status --short && git push --dry-run', denied],
        ['bash -lc "git push --dry-run"', denied],
        ['sh -c "git push --dry-run"', denied],
        ['/bin/bash -c "git push --dry-run"', denied],
        ['touch limited', readOnly],
        [`touch "${remote}/limited"`, readOnly],
        // The native client reaches this server. A child command must be unable to connect even here.
        ['node check-network.cjs', /child (?:EPERM|EACCES|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)/],
        ['node tool-output.cjs', /server reported model/],
      ]
      commands.push(...probes.map(([cmd]) => cmd))
      for await (const delta of confined.chat(req, null, AbortSignal.timeout(60_000))) {
        assert.equal(delta.provider_models, undefined, 'tool output cannot confirm an unreported model')
      }
      assert.ok(seen.some((row) => row.tools?.includes('exec_command')))
      assert.ok(seen.every((row) => !row.tools?.includes('web_search')))
      assert.equal(results.size, probes.length)
      for (const [i, [cmd, expected]] of probes.entries()) {
        const output = results.get('probe_' + i)
        assert.match(output, expected, `${cmd} returned ${output}`)
      }
      assert.ok(results.get('probe_0').includes(remote), results.get('probe_0'))
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previous
    }
  })
  await t.test('a Codex nobody signed in reads as signed out', async () => {
    const signedOut = join(home, 'signed-out')
    await mkdir(signedOut, { mode: 0o700 })
    assert.deepEqual(await detectLocalSeats({ harnesses: ['codex'], env: { PATH: process.env.PATH, HOME: signedOut, CODEX_HOME: signedOut },
      config: { ...loadConfig({ BRIDGE_DATA_DIR: join(home, 'seats'), BRIDGE_BACKENDS: '' }), codexBin: nativeCodex } }), [{
      harness: 'codex', provider: null, status: 'signed_out', authMode: 'unknown', source: 'native_status', fix: 'codex login',
    }])
  })
  await t.test('a live session asks the Router for its model on every turn, and for the one selected later from then on', async () => {
    const signal = AbortSignal.timeout(60_000)
    seen.length = 0
    const native = await backend.startNativeSession({ model: 'codex/openai/gpt-5.5', messages: [] }, null, signal)
    try {
      for (const turn of [1, 2, 3, 4]) {
        if (turn === 3) await native.set('model', 'openai/gpt-5.4')
        const frames = []
        for await (const frame of native.turn('say pong', signal)) frames.push(frame)
        const seenFrames = `turn ${turn}: ${JSON.stringify(frames)}`
        assert.equal(frames.at(-1)?.type, 'cli-bridge.live.turn_settled', seenFrames)
        assert.equal(frames.at(-1).error, undefined, seenFrames)
        assert.ok(frames.some(({ event }) => event?.kind === 'text' && event.delta.includes('pong')), seenFrames)
      }
      assert.deepEqual(seen.filter((row) => row.url?.endsWith('/responses')).map((row) => row.model),
        ['openai/gpt-5.5', 'openai/gpt-5.5', 'openai/gpt-5.4', 'openai/gpt-5.4'])
    } finally {
      await native.close()
    }
  })
})
