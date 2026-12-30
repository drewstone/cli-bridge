// A stand-in `codex app-server --listen stdio://` speaking the JSON-RPC subset the Bridge's native session uses,
// with the semantics measured on Codex 0.169.0: `turn/steer` is accepted at once and applied after the running
// tool call, as a `userMessage` item carrying the steer's `clientUserMessageId`; under approval policy `untrusted`
// a command asks `item/commandExecution/requestApproval` and an MCP tool call asks `mcpServer/elicitation/request`;
// `turn/interrupt` ends the turn `interrupted`. The scripted model reads the turn's last user message:
// `wait <s>` runs the MCP tool wait_seconds for s seconds, `run <file>` asks approval for a command that writes it,
// `mcp <nonce>` asks approval for an MCP tool call, `commit <file> [branch]` commits a new file in the working
// repository and pushes it to `branch` of origin, `remember <word>` and `recall` span turns, and `view <file>` views
// an image with the items measured on Codex 0.172.0: a commentary message, an `imageView` item for its code-mode
// call, then the answer. `thread/resume` also accepts a thread whose rollout file lies under `sessions/` of the
// Codex home, with the memory of a first typed prompt `remember <word>`.
// Measured on Codex 0.177.4: `turn/start` may name a `collaborationMode`, which the thread keeps for later turns.
// In plan mode `ask <id>` asks `item/tool/requestUserInput` (outside it Codex refuses the tool) and `plan <file>`
// ends the turn with a `plan` item; `Implement the plan.` outside plan mode writes that file. `describe` reports
// the turn's `image` input item, a data URL. `skills/list` names the skills under `skills/` of the Codex home, and a turn
// whose input carries a `skill` item answers with that skill's last line. `thread/compact/start` compacts as a turn
// of its own with a `contextCompaction` item. `spawn <file> [v1]` starts a sub-agent on a thread of its own, which
// asks approval for a command that writes the file; the parent thread reports it with `subAgentActivity` items, or
// with `collabAgentToolCall` items naming the child when `v1` asks for the older tool family's lines.
// A prompt whose last word is `burst` has its whole turn, from the answer to `turn/start` through `turn/completed`,
// written in one write, which is how a loaded reader receives a short turn. Use it only with a verb that asks nothing.
// Launch arguments, the effective config and every request are appended to codex-fixture.log in the working
// directory, one JSON line each; the Router key is logged only as present or absent.
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const { randomUUID } = require('node:crypto')

if (process.argv.includes('--version')) { console.log('codex-cli 0.169.0'); process.exit(0) }
if (!process.argv.includes('app-server')) { console.error('fixture: only app-server'); process.exit(2) }

const log = (entry) => fs.appendFileSync(path.join(process.cwd(), 'codex-fixture.log'), `${JSON.stringify(entry)}\n`)
const home = process.env.CODEX_HOME || ''
const config = home && fs.existsSync(path.join(home, 'config.toml')) ? fs.readFileSync(path.join(home, 'config.toml'), 'utf8') : ''
log({ launched: true, pid: process.pid, argv: process.argv.slice(2), codexHome: home, mcpServers: [...config.matchAll(/^\[mcp_servers\.([\w-]+)\]/gmu)].map((m) => m[1]),
  authFile: Boolean(home) && fs.existsSync(path.join(home, 'auth.json')), routerKey: Boolean(process.env.TANGLE_API_KEY) })

let held = null // the lines of a `burst` turn, until it completes
const send = (message) => {
  const line = `${JSON.stringify(message)}\n`
  if (held) held.push(line)
  else process.stdout.write(line)
}
const notify = (method, params) => send({ method, params })
const threads = new Map() // id -> { memory }
const answers = new Map() // server request id -> resolve
let nextServerRequest = 0
let active = null // { threadId, turnId, steers: [], stop }

const ask = (method, params) => new Promise((resolve) => {
  const id = nextServerRequest++
  answers.set(id, resolve)
  send({ id, method, params })
})
/** The first user prompt of the thread's rollout under `sessions/` of the Codex home, or null when there is none. */
const rolloutPrompt = (threadId) => {
  const root = path.join(home, 'sessions')
  if (!home || !fs.existsSync(root)) return null
  const file = fs.readdirSync(root, { recursive: true }).map(String).find((name) => name.endsWith(`-${threadId}.jsonl`))
  if (!file) return null
  for (const line of fs.readFileSync(path.join(root, file), 'utf8').split('\n')) {
    const payload = line ? JSON.parse(line).payload : null
    // Codex writes user-role records of its own (the AGENTS.md instructions, the environment) before the typed prompt.
    const said = payload?.type === 'message' && payload.role === 'user' ? String(payload.content?.[0]?.text ?? '') : null
    if (said !== null && !/^(?:# AGENTS\.md instructions for |<environment_context>)/u.test(said)) return said
  }
  return ''
}
/** The skills under `skills/` of the Codex home, as `skills/list` reports them. */
const skills = () => {
  const root = path.join(home, 'skills')
  if (!home || !fs.existsSync(root)) return []
  return fs.readdirSync(root).sort().flatMap((name) => {
    const file = path.join(root, name, 'SKILL.md')
    if (!fs.existsSync(file)) return []
    const description = /^description:\s*(.+)$/mu.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? ''
    return [{ name, description, path: file, scope: 'user', enabled: !name.startsWith('disabled-'), pluginId: null }]
  })
}
const item = (threadId, turnId, value, started = true) => notify(started ? 'item/started' : 'item/completed', { item: value, threadId, turnId })
const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  active.stop = () => { clearTimeout(timer); resolve() }
})

async function runTurn(threadId, turnId, text, input) {
  const thread = threads.get(threadId)
  const usage = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }
  const call = (inputTokens, cached, output) => {
    const last = { totalTokens: inputTokens + output, inputTokens, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 }
    for (const key of Object.keys(usage)) usage[key] += last[key]
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: { ...usage }, last, modelContextWindow: 1000 } })
  }
  let reply
  const [verb, arg, branch] = text.split(/\s+/u)
  const skill = input.find((part) => part.type === 'skill')
  if (skill) {
    // Codex puts the skill's file before the model with the user's text.
    reply = `SKILL ${skill.name} ${fs.readFileSync(skill.path, 'utf8').trim().split('\n').at(-1)} TEXT ${text}`
  } else if (verb === 'spawn') {
    const child = randomUUID(), childTurn = randomUUID(), older = branch === 'v1'
    const turn = (status) => ({ threadId: child, turn: { id: childTurn, items: [], status, error: null } })
    const spawn = older
      ? { type: 'collabAgentToolCall', id: `call_${randomUUID()}`, tool: 'spawnAgent', status: 'inProgress', senderThreadId: threadId, receiverThreadIds: [],
        prompt: `write ${arg}\nand say so`, model: '', reasoningEffort: null, agentsStates: {} }
      : { type: 'subAgentActivity', id: `call_${randomUUID()}`, kind: 'started', agentThreadId: child, agentPath: '/root/writer', model: 'fixture-model', reasoningEffort: null }
    item(threadId, turnId, spawn)
    item(threadId, turnId, older ? { ...spawn, status: 'completed', receiverThreadIds: [child], model: 'fixture-model',
      agentsStates: { [child]: { status: 'pendingInit', message: null } } } : spawn, false)
    notify('thread/started', { thread: { id: child } })
    notify('turn/started', turn('inProgress'))
    const wait = { type: 'collabAgentToolCall', id: `call_${randomUUID()}`, tool: 'wait', status: 'inProgress', senderThreadId: threadId,
      receiverThreadIds: older ? [child] : [], prompt: null, model: null, reasoningEffort: null, agentsStates: {} }
    item(threadId, turnId, wait)
    // The child's own items carry its thread id; they are not the parent turn's.
    const said = { type: 'agentMessage', id: `msg_${randomUUID()}`, text: 'CHILD WORKING' }
    item(child, childTurn, said)
    item(child, childTurn, said, false)
    const command = `/bin/bash -lc 'touch ${arg}'`
    const answer = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: child, turnId: childTurn, itemId: `call_${randomUUID()}`,
      command, cwd: process.cwd(), availableDecisions: ['accept', 'decline', 'cancel'] })
    log({ approval: 'child command', answer })
    const accepted = answer.decision === 'accept'
    if (accepted) fs.writeFileSync(path.join(process.cwd(), arg), 'written by the child')
    notify('turn/completed', turn(accepted ? 'completed' : 'failed'))
    if (!older) {
      const done = { type: 'subAgentActivity', id: `subagent-completed-${childTurn}`, kind: 'completed', agentThreadId: child, agentPath: '/root/writer', model: null, reasoningEffort: null }
      item(threadId, turnId, done)
      item(threadId, turnId, done, false)
    }
    reply = accepted ? 'CHILD WROTE' : 'CHILD REFUSED'
    item(threadId, turnId, { ...wait, status: 'completed', agentsStates: older ? { [child]: { status: accepted ? 'completed' : 'errored', message: reply } } : {} }, false)
  } else if (verb === 'wait') {
    const id = `call_${randomUUID()}`
    const tool = { type: 'mcpToolCall', id, server: 'conformance', tool: 'wait_seconds', status: 'inProgress', arguments: { seconds: Number(arg) }, result: null, error: null }
    item(threadId, turnId, tool)
    call(10, 0, 2)
    await sleep(Number(arg) * 1000)
    if (active.interrupted) return
    item(threadId, turnId, { ...tool, status: 'completed', result: { content: [{ type: 'text', text: 'waited' }] } }, false)
    const steer = active.steers.shift()
    if (steer) {
      // The steer reaches the model after the tool call, as its own user message of this turn.
      const message = { type: 'userMessage', id: randomUUID(), clientId: steer.clientId, content: steer.input }
      item(threadId, turnId, message)
      item(threadId, turnId, message, false)
      reply = `ECHO(${steer.input[0].text})`
    } else reply = 'waited'
  } else if (verb === 'run') {
    const id = `call_${randomUUID()}`
    const command = `/bin/bash -lc 'touch ${arg}'`
    const execution = { type: 'commandExecution', id, command, cwd: process.cwd(), status: 'inProgress', aggregatedOutput: null, exitCode: null }
    item(threadId, turnId, execution)
    const answer = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId, turnId, itemId: id, command, cwd: process.cwd(),
      availableDecisions: ['accept', 'decline', 'cancel'] })
    log({ approval: 'command', answer })
    const accepted = answer.decision === 'accept'
    if (accepted) fs.writeFileSync(path.join(process.cwd(), arg), 'written')
    item(threadId, turnId, { ...execution, status: accepted ? 'completed' : 'declined', exitCode: accepted ? 0 : null }, false)
    reply = accepted ? 'RAN' : 'REFUSED'
  } else if (verb === 'mcp') {
    const id = `call_${randomUUID()}`
    const tool = { type: 'mcpToolCall', id, server: 'conformance', tool: 'write_nonce', status: 'inProgress', arguments: { nonce: arg }, result: null, error: null }
    item(threadId, turnId, tool)
    const answer = await ask('mcpServer/elicitation/request', { threadId, turnId, serverName: 'conformance', mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'write_nonce', tool_params: { nonce: arg } },
      message: 'Allow the conformance MCP server to run tool "write_nonce"?', requestedSchema: { type: 'object', properties: {} } })
    log({ approval: 'mcp', answer })
    const accepted = answer.action === 'accept'
    item(threadId, turnId, { ...tool, status: accepted ? 'completed' : 'failed', result: accepted ? { content: [{ type: 'text', text: `nonce ${arg} written` }] } : null,
      error: accepted ? null : { message: 'user rejected MCP tool call' } }, false)
    reply = accepted ? `Tool write_nonce returned: nonce ${arg} written` : 'REFUSED'
  } else if (verb === 'commit') {
    // `commit <file> [branch]`: commit a new file in the working repository and push it to `branch` of origin.
    const git = (...args) => require('node:child_process').execFileSync('git', args, { cwd: process.cwd(), stdio: 'ignore' })
    fs.writeFileSync(path.join(process.cwd(), arg), `${arg}\n`)
    git('add', arg)
    git('commit', '-m', `fixture ${arg}`)
    if (branch) git('push', 'origin', `HEAD:refs/heads/${branch}`)
    reply = 'COMMITTED'
  } else if (verb === 'view') {
    const commentary = { type: 'agentMessage', id: `msg_${randomUUID()}`, text: '', phase: 'commentary' }
    item(threadId, turnId, commentary)
    notify('item/agentMessage/delta', { threadId, turnId, itemId: commentary.id, delta: 'I will open the image.' })
    item(threadId, turnId, { ...commentary, text: 'I will open the image.' }, false)
    call(10, 0, 2)
    const view = { type: 'imageView', id: `exec-${randomUUID()}`, path: path.join(process.cwd(), arg) }
    item(threadId, turnId, view)
    item(threadId, turnId, view, false)
    reply = JSON.stringify({ viewed: arg })
  } else if (verb === 'ask') {
    if (thread.mode !== 'plan') reply = 'request_user_input is unavailable in Default mode'
    else {
      const answer = await ask('item/tool/requestUserInput', { threadId, turnId, itemId: `call_${randomUUID()}`, isBlocking: true, autoResolutionMs: null,
        questions: [{ id: arg, header: 'Color', question: 'Which color?', isOther: true, isSecret: false,
          options: [{ label: 'Blue', description: 'the blue one' }, { label: 'Red', description: 'the red one' }] }] })
      reply = `ANSWERED ${JSON.stringify(answer.answers ?? null)}`
    }
  } else if (verb === 'plan' && thread.mode === 'plan') {
    const plan = { type: 'plan', id: randomUUID(), text: '' }
    item(threadId, turnId, plan)
    item(threadId, turnId, { ...plan, text: `# Plan\n1. write ${arg}\n` }, false)
    thread.planned = arg
    reply = 'Here is the plan.'
  } else if (text === 'Implement the plan.' && thread.planned) {
    if (thread.mode === 'plan') reply = 'STILL PLANNING'
    else {
      fs.writeFileSync(path.join(process.cwd(), thread.planned), 'implemented')
      reply = `IMPLEMENTED ${thread.planned}`
    }
  } else if (verb === 'describe') {
    const [, mediaType, data] = /^data:([^;]+);base64,(.*)$/u.exec(input.find((part) => part.type === 'image')?.url ?? '') ?? []
    reply = data ? `IMAGE ${mediaType} ${Buffer.from(data, 'base64').length} bytes` : 'NO IMAGE'
  } else if (verb === 'remember') {
    thread.memory = arg
    reply = 'OK'
  } else if (verb === 'recall') {
    reply = `you said ${thread.memory}${thread.compactions ? ` (compacted ${thread.compactions})` : ''}`
  } else reply = `ECHO(${text})`
  const message = { type: 'agentMessage', id: `msg_${randomUUID()}`, text: '' }
  item(threadId, turnId, message)
  const half = Math.ceil(reply.length / 2)
  for (const delta of [reply.slice(0, half), reply.slice(half)]) notify('item/agentMessage/delta', { threadId, turnId, itemId: message.id, delta })
  item(threadId, turnId, { ...message, text: reply }, false)
  call(13, 2, 3)
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line)
  log({ method: request.method ?? null, id: request.id ?? null, params: request.params ?? null, result: request.result ?? null })
  if (request.method === undefined && answers.has(request.id)) {
    const resolve = answers.get(request.id)
    answers.delete(request.id)
    notify('serverRequest/resolved', { threadId: active?.threadId, requestId: request.id })
    resolve(request.result ?? { decision: 'cancel', action: 'cancel' })
    return
  }
  const reply = (result) => send({ id: request.id, result })
  const refuse = (message) => send({ id: request.id, error: { code: -32600, message } })
  const params = request.params ?? {}
  switch (request.method) {
    case 'initialize': return reply({ userAgent: 'fixture/0.169.0', codexHome: home, platformFamily: 'unix', platformOs: 'linux' })
    case 'initialized': return undefined
    case 'thread/start': {
      if (path.basename(process.cwd()).startsWith('broken-config-')) return refuse('failed to load config: invalid model table')
      const id = randomUUID()
      threads.set(id, { memory: null, mode: 'default', planned: null })
      reply({ thread: { id, cwd: params.cwd }, model: 'fixture-model', reasoningEffort: null })
      return notify('thread/started', { thread: { id } })
    }
    case 'thread/resume': {
      // A thread this process did not start is resumed from its rollout in the Codex home, as Codex does.
      if (!threads.has(params.threadId)) {
        const said = rolloutPrompt(params.threadId)
        if (said === null) return refuse(`no rollout found for thread id ${params.threadId}`)
        threads.set(params.threadId, { memory: said.startsWith('remember ') ? said.slice('remember '.length) : null, mode: 'default', planned: null })
      }
      return reply({ thread: { id: params.threadId }, model: 'fixture-model', reasoningEffort: null })
    }
    case 'thread/fork': {
      // The answer names the fork's own model and effort, which need not be this thread's.
      const id = randomUUID()
      threads.set(id, { ...threads.get(params.threadId) })
      reply({ thread: { id, forkedFromId: params.threadId }, model: 'fork-model', reasoningEffort: 'low' })
      return notify('thread/started', { thread: { id } })
    }
    case 'turn/start': {
      if (active) return refuse('a turn is already running')
      const turnId = randomUUID()
      if (/\sburst$/u.test(String(params.input?.[0]?.text ?? ''))) held = []
      if (params.collaborationMode) {
        threads.get(params.threadId).mode = params.collaborationMode.mode
        notify('thread/settings/updated', { threadId: params.threadId, threadSettings: { collaborationMode: params.collaborationMode } })
      }
      active = { threadId: params.threadId, turnId, steers: [], stop: () => {} }
      reply({ turn: { id: turnId, items: [], status: 'inProgress', error: null } })
      notify('turn/started', { threadId: params.threadId, turn: { id: turnId, items: [], status: 'inProgress', error: null } })
      const prompt = { type: 'userMessage', id: randomUUID(), clientId: null, content: params.input }
      item(params.threadId, turnId, prompt)
      item(params.threadId, turnId, prompt, false)
      const turn = active
      void runTurn(params.threadId, turnId, String((params.input ?? []).find((part) => part.type === 'text')?.text ?? ''), params.input ?? []).then(() => {
        notify('turn/completed', { threadId: params.threadId, turn: { id: turnId, items: [], status: turn.interrupted ? 'interrupted' : 'completed', error: null } })
        if (held) {
          const lines = held
          held = null
          process.stdout.write(lines.join(''))
        }
        if (active === turn) active = null
      })
      return undefined
    }
    case 'skills/list': return reply({ data: (params.cwds ?? []).map((cwd) => ({ cwd, skills: skills(), errors: [] })) })
    case 'thread/compact/start': {
      if (active) return refuse('a turn is already running')
      const turn = (status) => ({ threadId: params.threadId, turn: { id: turnId, items: [], status, error: null } })
      const turnId = randomUUID()
      const compaction = { type: 'contextCompaction', id: randomUUID() }
      const thread = threads.get(params.threadId)
      thread.compactions = (thread.compactions ?? 0) + 1
      reply({})
      notify('turn/started', turn('inProgress'))
      item(params.threadId, turnId, compaction)
      item(params.threadId, turnId, compaction, false)
      return notify('turn/completed', turn('completed'))
    }
    case 'turn/steer': {
      if (!active || active.turnId !== params.expectedTurnId) return refuse('no active turn to steer')
      active.steers.push({ clientId: params.clientUserMessageId, input: params.input })
      return reply({ turnId: active.turnId })
    }
    case 'turn/interrupt': {
      if (!active || active.turnId !== params.turnId) return refuse('no active turn')
      active.interrupted = true
      active.stop()
      return reply({})
    }
    default: return refuse(`fixture: ${request.method} is not implemented`)
  }
})
