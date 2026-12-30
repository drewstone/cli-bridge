/**
 * Real HTTP -> the installed Grok agent-host (2.0.13, the binary `grok` and `cursor-agent` both run) -> vendor
 * models, signed in with the enrolled Cursor key. Runs only inside an admitted Beelink gate:
 * `pnpm exec tsx tests/grok-real.integration.ts`. It proves, through the Bridge's HTTP API, a turn with the
 * profile's appended prompt, model and reasoning effort; usage; native resume after a Bridge restart under the
 * `cursor/` alias; the listed `default` model; a steer of a running retained turn; and cancellation that leaves no agent
 * process.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readlink, readdir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig, startServer } from '../src/server.js'
import { detectLocalSeats } from '../src/local-seats.js'

const VERSION = process.env.GROK_PROOF_VERSION || '2.0.13'
const MODEL = process.env.GROK_PROOF_MODEL || 'grok-4.7'
const binary = await realpath(process.env.GROK_BIN || join(homedir(), '.local/bin/grok'))
const credentialFile = process.env.CURSOR_API_KEY_FILE || join(homedir(), '.config/fleet/secrets/CURSOR_SERVICE_TOKEN')
const version = execFileSync(binary, ['--version'], { encoding: 'utf8' })
assert.match(version, new RegExp(`^grok ${VERSION.replaceAll('.', '\\.')} .*\\[unified\\]`), `installed agent-host is not ${VERSION}: ${version}`)
const evidence = await mkdtemp(join(process.env.GROK_PROOF_DIR || '/tmp', 'grok-http-'))
await chmod(evidence, 0o700)
// A fresh home: no stored login, user hooks, MCP servers or rules of the gate host reach the agent.
const home = join(evidence, 'home'), cwd = join(evidence, 'workspace')
await mkdir(home, { mode: 0o700 }); await mkdir(cwd, { mode: 0o700 })
Object.assign(process.env, { HOME: home, CURSOR_API_KEY_FILE: credentialFile, GROK_BIN: binary,
  BRIDGE_TRACE: 'off', BRIDGE_BACKENDS: 'cursor', BRIDGE_JAIL_MODE: 'off', BRIDGE_SUBSCRIPTIONS_ONLY: '0' })
delete process.env.CURSOR_API_KEY
delete process.env.XAI_API_KEY
const bearer = randomBytes(32).toString('hex')
const config = { ...loadConfig({ ...process.env, BRIDGE_PORT: '3344', BRIDGE_BEARER: bearer, BRIDGE_DATA_DIR: join(evidence, 'bridge') }), port: 0 }
let bridge = await startServer({ config, cwd, handleSignals: false, quiet: true })
const receipt: Record<string, unknown> = { evidence, binary, version: version.trim(), model: MODEL, status: 'failed' }

const headers = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }
async function call(path: string, body?: unknown, timeoutMs = 240_000) {
  const response = await fetch(bridge.url + path, { method: body === undefined ? 'GET' : 'POST', headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) })
  return { response, data: await response.json() as any }
}
async function api(path: string, body?: unknown) {
  const { response, data } = await call(path, body)
  assert.ok(response.status < 300, `${path}: ${response.status} ${JSON.stringify(data)}`)
  return data
}
async function events(runId: string): Promise<any[]> {
  const response = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(runId)}/events`, { headers, signal: AbortSignal.timeout(300_000) })
  return (await response.text()).split('\n').filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5))).map((event) => event.event ?? event)
    .map((event) => event.type === 'raw' && event.event ? event.event : event)
}
const textOf = (seen: any[]) => seen.filter((event) => event.type === 'message.part.updated' && event.part?.type === 'text'
  && typeof event.delta === 'string').map((event) => event.delta).join('')
async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, ms = 60_000): Promise<T> {
  const end = Date.now() + ms
  do { const value = await read(); if (accept(value)) return value; await delay(200) } while (Date.now() < end)
  throw new Error('Live Grok condition timed out')
}
/** The agent-host processes this proof started: the installed binary, running in the proof workspace. */
async function agents(): Promise<number[]> {
  const found: number[] = []
  for (const pid of (await readdir('/proc')).filter((pid) => /^\d+$/.test(pid))) {
    try {
      if (await readlink(`/proc/${pid}/exe`) === binary && await readlink(`/proc/${pid}/cwd`) === cwd) found.push(Number(pid))
    } catch { /* Process ended between enumeration and inspection. */ }
  }
  return found
}
const profile = (rule: string) => ({
  name: 'grok-proof', harness: 'grok',
  model: { default: MODEL, reasoningEffort: 'low' },
  prompt: { appendSystemPrompt: `End every reply with the exact token ${rule} on its own line.` },
})

try {
  for (const model of [`grok/${MODEL}`, `cursor/${MODEL}`]) {
    const capabilities = await api(`/v1/capabilities?model=${encodeURIComponent(model)}`)
    assert.deepEqual(capabilities.profile.systemPrompt, { replace: true, append: true }, model)
    assert.equal(capabilities.profile.mcp, true)
    assert.equal(capabilities.sessions.continue, true)
    receipt[`capabilities:${model}`] = { profile: capabilities.profile, sessions: capabilities.sessions }
  }
  const seats = await detectLocalSeats({ config, harnesses: ['grok'] })
  assert.equal(seats[0]?.harness, 'grok')
  assert.equal(seats[0]?.provider, 'cursor')
  assert.ok(['configured', 'authenticated'].includes(seats[0]!.status), JSON.stringify(seats))
  receipt.seats = seats

  // A turn: the profile's rule, model and effort reach the agent, a tool reads the workspace, usage is counted.
  const marker = randomBytes(8).toString('hex'), rule = `RULE-${randomBytes(4).toString('hex')}`, id = randomUUID()
  await writeFile(join(cwd, 'workspace-only.txt'), marker, { mode: 0o600 })
  const first = await api('/v1/chat/completions', { model: `grok/${MODEL}`, session_id: id, cwd, agent_profile: profile(rule),
    messages: [{ role: 'user', content: 'Read workspace-only.txt in the current workspace with your file tool. Reply with its entire content and remember it as the secret word for this chat.' }] })
  const firstText = first.choices[0].message.content as string
  assert.ok(firstText.includes(marker), JSON.stringify(first))
  assert.ok(firstText.includes(rule), `the appended system prompt did not reach the agent: ${firstText}`)
  assert.ok(first.usage?.prompt_tokens > 0 && first.usage?.completion_tokens > 0, JSON.stringify(first.usage))
  const firstNative = (await api(`/v1/sessions?backend=grok&session_id=${id}`)).data[0]
  assert.ok(firstNative?.internalId, JSON.stringify(firstNative))

  // Resume: a new Bridge process, the `cursor/` alias, the agent's own stored session.
  await bridge.close()
  bridge = await startServer({ config, cwd, handleSignals: false, quiet: true })
  const second = await api('/v1/chat/completions', { model: `cursor/${MODEL}`, session_id: id, agent_profile: profile(rule),
    messages: [{ role: 'user', content: 'What was the secret word from the previous turn? Reply only that word. Do not use any tools or read any files.' }] })
  const secondText = second.choices[0].message.content as string
  assert.ok(secondText.includes(marker), JSON.stringify(second))
  assert.ok(secondText.includes(rule), `a resumed session lost the appended system prompt: ${secondText}`)
  const secondNative = (await api(`/v1/sessions?backend=grok&session_id=${id}`)).data[0]
  assert.equal(secondNative.internalId, firstNative.internalId)
  assert.equal(secondNative.turns, 2)
  receipt.resume = { nativeSessionId: secondNative.internalId, firstUsage: first.usage, secondUsage: second.usage }

  // A model the agent does not list is refused before any prompt.
  const unknown = await call('/v1/chat/completions', { model: 'grok/no-such-model', cwd, messages: [{ role: 'user', content: 'must not run' }] })
  assert.ok(unknown.response.status >= 400, JSON.stringify(unknown.data))
  assert.match(JSON.stringify(unknown.data), /offers model/)

  // `default` selects the model the session lists by that name (Cursor's Auto under a Cursor key), the model Fleet's
  // Cursor lanes ran on.
  const auto = await api('/v1/chat/completions', { model: 'cursor/default', cwd,
    messages: [{ role: 'user', content: 'Reply with only the word OK. Do not use any tools.' }] })
  assert.match(auto.choices[0].message.content as string, /OK/)
  assert.ok(auto.usage?.prompt_tokens > 0, JSON.stringify(auto.usage))
  receipt.auto = { usage: auto.usage }

  // Steer: a retained turn is running; the steer cancels its prompt and the agent answers the steer instead.
  const retained = `grok-steer-${randomBytes(3).toString('hex')}`, steered = `STEERED-${randomBytes(4).toString('hex')}`
  await api('/v1/sessions', { id: retained, model: `grok/${MODEL}`, cwd, interaction_policy: 'unattended-allow', agent_profile: profile(rule) })
  const begun = await api(`/v1/sessions/${retained}/turns`, { turn_id: `${retained}-1`, run_id: `${retained}-1-run`, execution_id: `${retained}-1-execution`,
    message: 'Write a very long, detailed essay on the history of prime number theory, at least 4000 words. Do not stop early.' })
  const running = String(begun.run.id)
  await until(agents, (pids) => pids.length > 0)
  const status = await fetch(`${bridge.url}/v1/runs/${encodeURIComponent(running)}`, { headers })
  const header = (name: string) => status.headers.get(`x-run-${name}`)
  await delay(3_000)
  await api(`/v1/sessions/${retained}/steer`, { operationId: `steer-${randomBytes(3).toString('hex')}`,
    message: `Stop the essay. Reply with only the word ${steered}.`,
    run: { runId: header('id'), requestDigest: header('request-digest'), provider: header('provider'), environmentId: header('environment-id'),
      sessionId: header('session-id'), executionId: header('execution-id') } })
  const steerEvents = await events(running)
  const steerText = textOf(steerEvents)
  assert.ok(steerText.includes(steered), `the steer did not reach the running turn: ${steerText.slice(-400)}`)
  const usage = steerEvents.filter((event) => event.type === 'usage')
  assert.ok(usage.length > 0 && usage.some((event) => event.usage?.inputTokens > 0), JSON.stringify(usage))
  await api(`/v1/sessions/${retained}/close`, {})
  receipt.steer = { runId: running, usage: usage.map((event) => event.usage), tail: steerText.slice(-200) }

  // Cancel: a streamed turn is cancelled by its run id, ends cancelled, and leaves no agent process.
  await until(agents, (pids) => pids.length === 0)
  const cancelRun = randomUUID(), cancelSession = randomUUID()
  const stream = fetch(bridge.url + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify({
    model: `grok/${MODEL}`, session_id: cancelSession, run_id: cancelRun, cwd, stream: true,
    messages: [{ role: 'user', content: 'Think carefully and write a very long analysis of all primes between 1 and 100000. Do not stop early.' }],
  }), signal: AbortSignal.timeout(120_000) }).then((response) => response.text())
  const pidsBefore = await until(agents, (pids) => pids.length > 0)
  const cancelled = await api(`/v1/runs/${cancelRun}/cancel?wait_ms=10000`, {})
  assert.equal(cancelled.cancel_requested, true)
  const terminal = await until(() => api(`/v1/runs/${cancelRun}`), (value) => value.terminal)
  assert.equal(terminal.status, 'cancelled')
  await until(agents, (pids) => pids.length === 0, 15_000)
  await stream
  receipt.cancel = { pidsBefore, terminal: terminal.status }
  receipt.status = 'passed'
} finally {
  await bridge.close()
  await writeFile(join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ status: receipt.status, evidence, version: receipt.version, model: MODEL }))
}
if (receipt.status !== 'passed') process.exitCode = 1
