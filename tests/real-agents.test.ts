/**
 * The release check's list of agents: each one's real program (tests/real-agents), started by a real Bridge listener
 * against a scripted model, answers one turn and remembers it in the next. Every agent the Bridge serves is on the
 * list as proven, skipped with its reason, or failed. No account, key or live model: the proxy refuses every host but
 * this one. How each agent is pointed at a model is agent-container's tests/harness/scripts/cli-bridge-conformance.mjs.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localBackends } from '../src/config.js'
import { loadConfig, startServer, type BridgeServer } from '../src/server.js'
import { realAgents } from './real-agents/programs.js'
import { SCRIPTED_MODEL as model, scriptedModel } from './scripted-model.js'

const agents = realAgents()
const KEY = 'made-up-key'
/** The model id of the agents that take one from the request; the others answer with the one their configuration names. */
const models: Partial<Record<keyof typeof agents, string>> = { claude: model, codex: model, opencode: `tangle/${model}`, gemini: model,
  prime: `tangle/${model}`, pi: `tangle/${model}`, droid: `custom:${model}` }

describe('every agent answers through its real program', () => {
  const saved = { ...process.env }
  const list = new Map<string, string>()
  const server = scriptedModel()
  let root: string, bridge: BridgeServer, piBridge: BridgeServer

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, v1 = `${origin}/v1`
    root = await realpath(await mkdtemp(join(tmpdir(), 'real-agents-')))
    const home = join(root, 'home')
    const provider = (apiKey: string) => ({ baseUrl: v1, apiKey, api: 'openai-completions', models: [{ id: model, name: model }] })
    const files: Record<string, string> = {
      '.prime-models.json': JSON.stringify({ providers: { tangle: { ...provider('TANGLE_API_KEY'), models: [{ id: model }] } } }),
      '.pi/agent/models.json': JSON.stringify({ providers: { tangle: { ...provider('$TANGLE_API_KEY'), models: [{ id: model, name: model, reasoning: false,
        input: ['text'], contextWindow: 128_000, maxTokens: 16_384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }),
      '.gemini/settings.json': JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }),
      '.openclaw/openclaw.json': JSON.stringify({ models: { providers: { tangle: provider('${TANGLE_API_KEY}') } },
        agents: { defaults: { model: { primary: `tangle/${model}` }, skipBootstrap: true } } }),
      '.grok/config.toml': `[models]\ndefault = "${model}"\n\n[model."${model}"]\nmodel = "${model}"\nenv_key = "XAI_API_KEY"\n`,
      '.factory/settings.json': JSON.stringify({ customModels: [{ id: `custom:${model}`, displayName: model, model, baseUrl: v1,
        apiKey: '${TANGLE_DROID_ENDPOINT_API_KEY}', provider: 'generic-chat-completion-api' }] }),
      '.dsh/cordis.patch.yml': ['- id: llm-pi-ai', '  config:', '    providers:', '      tangle:', '        api: openai-completions', `        baseURL: ${v1}`,
        '        apiKeyEnv: TANGLE_API_KEY', '        models:', `          - id: ${model}`,
        ...['agent-default-model', 'acp'].flatMap((id) => [`- id: ${id}`, '  config:', '    provider: tangle', `    model: ${model}`]), ''].join('\n'),
    }
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(home, path)), { recursive: true })
      await writeFile(join(home, path), text)
    }
    const nowhere = 'http://127.0.0.1:1', here = '127.0.0.1,localhost'
    Object.assign(process.env, {
      HOME: home, HTTP_PROXY: nowhere, HTTPS_PROXY: nowhere, http_proxy: nowhere, https_proxy: nowhere, NO_PROXY: here, no_proxy: here,
      TANGLE_API_KEY: KEY, OPENAI_API_KEY: KEY, OPENAI_BASE_URL: v1, OPENAI_MODEL: model,
      ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_MODEL: model,
      CODEX_TANGLE_ROUTER_URL: v1,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { tangle: { npm: '@ai-sdk/openai-compatible', name: 'Scripted',
        options: { baseURL: v1, apiKey: '{env:TANGLE_API_KEY}' }, models: { [model]: { name: model } } } } }),
      GEMINI_API_KEY: KEY, GOOGLE_GEMINI_BASE_URL: origin,
      KIMI_MODEL_NAME: model, KIMI_MODEL_PROVIDER_TYPE: 'openai', KIMI_MODEL_BASE_URL: v1, KIMI_MODEL_API_KEY: KEY,
      COPILOT_PROVIDER_BASE_URL: v1, COPILOT_PROVIDER_TYPE: 'openai', COPILOT_PROVIDER_API_KEY: KEY, COPILOT_MODEL: model, COPILOT_OFFLINE: 'true',
      XAI_API_KEY: KEY, GROK_MODELS_BASE_URL: v1, GROK_XAI_API_BASE_URL: v1,
      GOOSE_PROVIDER: 'openai', GOOSE_MODEL: model, GOOSE_DISABLE_KEYRING: '1',
      TANGLE_DROID_ENDPOINT_API_KEY: KEY, FACTORY_AIRGAP_ENABLED: 'true',
      PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    })
    const start = (backends: string, env: Record<string, string>) => startServer({ cwd: root, quiet: true, handleSignals: false,
      config: { ...loadConfig({ ...process.env, BRIDGE_HOST: '127.0.0.1', BRIDGE_TRACE: 'off', BRIDGE_BACKENDS: backends,
        BRIDGE_DATA_DIR: join(root, `state-${backends}`.slice(0, 200)), ...env,
        ...Object.fromEntries(Object.entries(agents).flatMap(([name, agent]) => 'bin' in agent ? [[`${name.toUpperCase()}_BIN`, agent.bin]] : [])) }), port: 0 } })
    bridge = await start(localBackends.map(({ name }) => name).filter((name) => name !== 'pi').join(','),
      { BRIDGE_JAIL_MODE: 'off', PRIME_MODELS_JSON: join(home, '.prime-models.json') })
    // Pi starts only inside a filesystem jail, which has to show it its own dependencies.
    piBridge = await start('pi', { BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_BACKEND: 'landlock', BRIDGE_JAIL_HOST_EGRESS_ENFORCED: '1',
      ...('bin' in agents.pi ? { BRIDGE_JAIL_RO_PATHS: /^(.*?\/node_modules)\//u.exec(agents.pi.bin)?.[1] ?? '' } : {}) })
  }, 60_000)

  afterAll(async () => {
    await Promise.all([bridge?.close(), piBridge?.close()])
    server.close()
    process.env = saved
    if (root) await rm(root, { recursive: true, force: true })
    console.log(['The release check of each agent\'s real program:', ...[...list].sort().map(([name, line]) => `  ${name.padEnd(16)} ${line}`)].join('\n'))
  })

  for (const { name, harness } of localBackends) {
    it.concurrent(`${harness} answers, and remembers its answer in the next turn`, async (context) => {
      const agent = agents[name], started = Date.now()
      if ('skip' in agent) {
        list.set(harness, `SKIPPED  ${agent.skip}`)
        context.skip(agent.skip)
        return
      }
      list.set(harness, 'FAILED')
      const cwd = join(root, name), word = `word-${randomBytes(4).toString('hex')}`
      await mkdir(cwd)
      for (const content of [`Reply with exactly ${word}`, 'Repeat your previous answer.']) {
        const response = await fetch(`${(name === 'pi' ? piBridge : bridge).url}/v1/chat/completions`, { method: 'POST',
          headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(110_000),
          body: JSON.stringify({ model: models[name] ? `${harness}/${models[name]}` : harness, cwd, stream: false, session_id: `real-${name}`, messages: [{ role: 'user', content }] }) })
        const body = await response.json() as Record<string, any>
        expect(response.status, JSON.stringify(body)).toBe(200)
        expect(body.choices[0].message.content).toContain(word)
      }
      list.set(harness, `PROVEN   ${((Date.now() - started) / 1000).toFixed(1)} s, two turns`)
    }, 230_000)
  }
})
