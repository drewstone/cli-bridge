import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const bin = process.env.DROID_BIN
const prompt = 'Report the result of the terminal formatting check.'
const tag = 'format-check'

it.skipIf(!bin)('runs an unrestricted formatting command using Droid’s advertised Execute schema', async () => {
  const root = await mkdtemp(join(tmpdir(), 'droid-format-'))
  const previousHome = process.env.FACTORY_HOME_OVERRIDE
  const results: string[] = []
  let required: string[] | undefined
  let properties: string[] = []
  let submitted: string[] = []
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string; parameters: { required?: string[]; properties: Record<string, unknown> } } }>
    }
    const isTurn = body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(prompt))
    const tool = body.tools?.find(entry => entry.function.name.toLowerCase() === 'execute')
    const result = body.messages.find(message => message.role === 'tool')
    if (result && isTurn) results.push(JSON.stringify(result.content))
    const ask = isTurn && tool && !result
    const fields: Record<string, unknown> = {
      command: "printf '%s%s' format passed",
      riskLevel: 'low',
      riskLevelReason: 'This command only prints text to standard output.',
      timeout: 10,
      run_in_background: false,
    }
    let delta: unknown = { role: 'assistant', content: 'Done' }
    if (ask) {
      required = tool.function.parameters.required ?? []
      properties = Object.keys(tool.function.parameters.properties)
      const args = Object.fromEntries(Object.entries(fields).filter(([key]) => properties.includes(key)))
      submitted = Object.keys(args)
      delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_format', type: 'function', function: {
        name: tool.function.name, arguments: JSON.stringify(args),
      } }] }
    }
    const frame = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({
      id: 'format', object: 'chat.completion.chunk', created: 1, model: tag, choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frame(delta, null) + frame({}, ask ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  })
  let bridge: BridgeServer | undefined
  try {
    await new Promise<void>((done, reject) => model.once('error', reject).listen(0, '127.0.0.1', done))
    const addr = model.address()
    if (!addr || typeof addr === 'string') throw new Error('scripted model needs a loopback port')
    const home = join(root, 'home')
    const cwd = join(root, 'work')
    await mkdir(cwd)
    await mkdir(join(home, '.factory'), { recursive: true })
    await writeFile(join(home, '.factory', 'settings.json'), JSON.stringify({ customModels: [{
      id: `custom:${tag}`, model: tag, displayName: 'Format', baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      provider: 'generic-chat-completion-api', apiKey: 'local-fixture',
    }] }))
    await symlink(resolve(bin!), join(root, 'native-droid'))
    const wrapper = join(root, 'droid')
    await writeFile(wrapper, '#!/bin/sh\nexport FACTORY_AIRGAP_ENABLED=true\nexec "$(dirname "$0")/native-droid" "$@"\n', { mode: 0o700 })
    process.env.FACTORY_HOME_OVERRIDE = home
    bridge = await startServer({ cwd, quiet: true, handleSignals: false, config: {
      ...loadConfig({ BRIDGE_BACKENDS: 'factory-droids', DROID_BIN: wrapper, BRIDGE_HOST: '127.0.0.1',
        BRIDGE_DATA_DIR: join(root, 'state'), BRIDGE_TRACE: 'off', BRIDGE_JAIL_MODE: 'off' }), port: 0,
    } })
    const url = bridge.url
    const post = async (path: string, body: unknown) => {
      const response = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) })
      expect(response.ok, await response.text()).toBe(true)
    }
    await post('/v1/sessions', { id: tag, cwd, model: `factory-droids/custom:${tag}`, interaction_policy: 'unattended-allow' })
    const run = tag + '-run'
    await post(`/v1/sessions/${tag}/turns`, { message: prompt, turn_id: tag + '-turn', execution_id: tag + '-exec', run_id: run })
    const events = await fetch(url + `/v1/runs/${run}/events`, { signal: AbortSignal.timeout(60_000) })
    expect(events.ok).toBe(true)
    await events.text()
    console.info('Droid Execute schema and call fields', { required, properties, submitted })
    expect(required).toBeDefined()
    expect(required!.filter(key => !submitted.includes(key))).toEqual([])
    expect(results.join('\n')).toContain('formatpassed')
  } finally {
    try {
      await bridge?.close()
    } finally {
      model.closeAllConnections()
      await new Promise<void>(done => model.close(() => done()))
      if (previousHome === undefined) delete process.env.FACTORY_HOME_OVERRIDE
      else process.env.FACTORY_HOME_OVERRIDE = previousHome
      await rm(root, { force: true, recursive: true })
    }
  }
}, 120_000)
