/**
 * Write-jail + AgentProfile instructions must compose (#145).
 *
 * Reported 2026-09-10: under BRIDGE_JAIL_MODE=write-jail an opencode turn with
 * prompt.instructions exited 1 before any model usage — opencode's startup
 * write of `<workspace>/.opencode/.gitignore` hit the read-only project bind.
 * PR #216 moved profile config into a per-turn bridge-owned config dir with
 * the project layer disabled; this test proves the composed behavior on the
 * real binary under the real jail, which no other test covers.
 *
 * The model is a local script. Skipped when the opencode binary or the jail
 * (bwrap) is unavailable.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { OpencodeBackend } from '../src/backends/opencode.js'
import { resolveJailSpec } from '../src/jail/resolve-spec.js'
import type { ChatDelta, ChatRequest } from '../src/backends/types.js'

const BIN = process.env.OPENCODE_BIN ?? join(homedir(), '.opencode/bin/opencode')
const BWRAP = '/usr/bin/bwrap'
const ENABLED = existsSync(BIN)
  && existsSync(BWRAP)
  && process.env.CLI_BRIDGE_SKIP_REAL_OPENCODE !== '1'

const workspaces: string[] = []
afterAll(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true })
})

describe('opencode profile instructions under the write jail', () => {
  it.skipIf(!ENABLED)('completes a turn without touching the read-only project tree', async () => {
    const savedConfigHome = process.env.XDG_CONFIG_HOME
    const saved = process.env.BRIDGE_JAIL_MODE
    const savedConfig = process.env.OPENCODE_CONFIG_CONTENT
    // OpenCode opens its log and database before a turn, and a test host's own home can be read-only.
    const savedData = process.env.XDG_DATA_HOME
    const data = mkdtempSync(join(tmpdir(), 'opencode-write-jail-data-'))
    workspaces.push(data)
    process.env.XDG_DATA_HOME = data
    process.env.BRIDGE_JAIL_MODE = 'write-jail'
    const frame = (delta: Record<string, unknown>, finish: string | null) => `data: ${JSON.stringify({ id: 'c',
      object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const model = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`${frame({ role: 'assistant', content: 'ok' }, null)}${frame({}, 'stop')}data: [DONE]\n\n`)
      })
    })
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ provider: { scripted: { npm: '@ai-sdk/openai-compatible', name: 'scripted',
      options: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'local' }, models: { m: { name: 'm', tool_call: true } } } } })
    try {
      const cwd = mkdtempSync(join(tmpdir(), 'opencode-write-jail-'))
      workspaces.push(cwd)
      // The route normally resolves this before calling the backend.
      const jailSpec = resolveJailSpec({ cwd, env: { BRIDGE_JAIL_MODE: process.env.BRIDGE_JAIL_MODE } })!
      jailSpec.hostLoopbackPorts = [(model.address() as AddressInfo).port]
      // Prepare the plugin in the same config directory the jailed process sees.
      process.env.XDG_CONFIG_HOME = join(jailSpec.root, '.config')
      const backend = new OpencodeBackend({ bin: BIN, timeoutMs: 120_000 })

      const request: ChatRequest = {
        cwd,
        jailSpec,
        session_id: 'write-jail-instructions',
        mode: 'byob',
        model: 'opencode/scripted/m',
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        agent_profile: {
          name: 'narrow',
          harness: 'opencode',
          prompt: { instructions: ['You are narrow. Reply with exactly one word.'] },
        },
      }

      const deltas: ChatDelta[] = []
      for await (const delta of backend.chat(request, null, new AbortController().signal)) {
        deltas.push(delta)
      }

      const failure = deltas.find((delta) => delta.finish_reason === 'error')
      expect(failure, `turn failed: ${JSON.stringify(failure ?? {})}`).toBeUndefined()
      expect(deltas.some((delta) => typeof delta.content === 'string' && delta.content.length > 0)).toBe(true)
      expect(deltas.at(-1)).toMatchObject({ finish_reason: 'stop' })
      expect(existsSync(join(cwd, '.opencode'))).toBe(false)
      expect(existsSync(join(jailSpec.root, '.local', 'state', 'opencode'))).toBe(true)
    } finally {
      if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = savedConfigHome
      if (saved === undefined) delete process.env.BRIDGE_JAIL_MODE
      else process.env.BRIDGE_JAIL_MODE = saved
      if (savedConfig === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
      else process.env.OPENCODE_CONFIG_CONTENT = savedConfig
      if (savedData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = savedData
      model.closeAllConnections()
      await new Promise<void>((resolve) => model.close(() => resolve()))
    }
  }, 180_000)
})

