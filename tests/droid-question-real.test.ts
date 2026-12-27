import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { canonicalCandidateDigest, interactionResponseCommandDigest, type InteractionRequest, type InteractionResponse } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'

const bin = process.env.DROID_BIN
const prompt = 'Choose a paint color for the sign.'
const tag = 'paint-choice'

it.skipIf(!bin)('returns the caller’s answer to Droid through a retained session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'droid-question-'))
  const previousHome = process.env.FACTORY_HOME_OVERRIDE
  const answers: string[] = []
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }>
    }
    const isTurn = body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(prompt))
    const tool = body.tools?.find(entry => entry.function.name.toLowerCase() === 'askuser')
    const result = body.messages.find(message => message.role === 'tool')
    if (result && isTurn) answers.push(JSON.stringify(result.content))
    const ask = isTurn && tool && !result
    const delta = ask ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_paint', type: 'function', function: {
      name: tool.function.name, arguments: JSON.stringify({ questionnaire: '1. [question] Which color?\n[topic] Paint\n[option] Blue\n[option] Green' }),
    } }] } : { role: 'assistant', content: 'Done' }
    const frame = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({
      id: 'paint', object: 'chat.completion.chunk', created: 1, model: tag, choices: [{ index: 0, delta, finish_reason }],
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
      id: `custom:${tag}`, model: tag, displayName: 'Paint', baseUrl: `http://127.0.0.1:${addr.port}/v1`,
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
    await post('/v1/sessions', { id: tag, cwd, model: `factory-droids/custom:${tag}`, interaction_policy: 'interactive' })
    const run = tag + '-run'
    await post(`/v1/sessions/${tag}/turns`, { message: prompt, turn_id: tag + '-turn', execution_id: tag + '-exec',
      run_id: run, interactions: { question: true, permission: true } })
    const events = await fetch(url + `/v1/runs/${run}/events`, { signal: AbortSignal.timeout(60_000) })
    const seen: string[] = []
    for await (const line of createInterface({ input: Readable.fromWeb(events.body!) })) {
      if (!line.startsWith('data:')) continue
      const outer = JSON.parse(line.slice(5))
      const event = outer.event ?? outer
      if (event.type === 'status' && ['completed', 'failed', 'cancelled'].includes(event.status)) break
      if (event.type !== 'interaction') continue
      const request = event.request as InteractionRequest
      seen.push(request.kind)
      expect(request.kind).toBe('question')
      const binding = { ...request.binding, requestDigest: request.requestDigest }
      const response: InteractionResponse = { id: request.id, outcome: 'accepted', data: { [request.answerSpec.fields[0]!.name]: ['Green'] } }
      await post(`/v1/runs/${run}/interactions/${encodeURIComponent(request.id)}/respond`, {
        binding, response, operationId: canonicalCandidateDigest(binding), commandDigest: interactionResponseCommandDigest({ binding, response }),
      })
    }
    expect(seen).toEqual(['question'])
    expect(answers.some(answer => answer.includes('Green'))).toBe(true)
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
