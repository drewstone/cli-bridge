import { describe, expect, it } from 'vitest'
import { genericCliBridgeCapabilities } from '../src/sessions/retained/capabilities.js'

describe('generic backend capability advertisement', () => {
  it('claims permissions and subagents for backends with a verified mapping', () => {
    for (const backend of ['opencode', 'claude-code', undefined]) {
      const capabilities = genericCliBridgeCapabilities(backend)
      expect(capabilities.profile.permissions).toBe(true)
      expect(capabilities.profile.subagents).toBe(true)
    }
  })

  it('does not claim codex permission or subagent mapping', () => {
    const codex = genericCliBridgeCapabilities('codex')
    expect(codex.profile.permissions).toBe(false)
    expect(codex.profile.subagents).toBe(false)
    // everything the codex backend does verify stays claimed
    expect(codex.profile.systemPrompt).toEqual({ replace: true, append: true })
    expect(codex.profile.tools).toBe(true)
    expect(codex.profile.mcp).toBe(true)
    expect(codex.profile.resources.files).toBe(true)
  })
})

describe('plan turns on the shared wire drivers', () => {
  // Plan turns are refused (501) until the shared Claude and Codex drivers carry a per-turn plan mode, so neither
  // backend may advertise a plan interaction a caller would wait for.
  it('advertises no plan interaction for Claude Code or Codex, and refuses a plan turn on both', async () => {
    const { ClaudeNativeBackend } = await import('../src/backends/claude-native-start.js')
    const { CodexBackend } = await import('../src/backends/codex.js')
    const { nativeTurnOptions } = await import('../src/sessions/retained/turn-options.js')
    const claude = new ClaudeNativeBackend({ bin: '/nonexistent/claude', timeoutMs: 1_000 } as never)
    const codex = new CodexBackend({ bin: '/nonexistent/codex', timeoutMs: 1_000 })
    expect(claude.nativeCapabilities().interactions?.kinds).not.toContain('plan')
    expect(codex.nativeCapabilities().interactions?.kinds).toEqual(['permission'])
    for (const backend of [claude, codex]) {
      await expect(nativeTurnOptions({ backend, parts: undefined, providerOptions: { permissionMode: 'plan' }, cwd: null, userHost: false }))
        .rejects.toMatchObject({ status: 501, code: 'capability_denied' })
    }
  })
})
