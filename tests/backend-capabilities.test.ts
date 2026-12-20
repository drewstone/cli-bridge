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

describe('interaction kinds from a registry row', () => {
  // An unproven or unmeasured cell is no capability: only a required or partial question or plan is offered. ACP's
  // permission ask is the protocol's own, so a row that does not rule it out keeps it.
  it('offers question and plan only from a required or partial cell', async () => {
    const { acpNativeCapabilities } = await import('../src/backends/live-session-native.js')
    const row = (cells: Record<string, string>) => ({ capabilities: Object.fromEntries(Object.entries(cells).map(([kind, cell]) => [kind, { kind: cell }])) }) as never
    expect(acpNativeCapabilities('x', {}, row({ permission: 'unproven', question: 'unproven', plan: 'unmeasured' })).interactions?.kinds).toEqual(['permission'])
    expect(acpNativeCapabilities('x', {}, row({ permission: 'required', question: 'partial', plan: 'required' })).interactions?.kinds)
      .toEqual(['permission', 'question', 'plan'])
    expect(acpNativeCapabilities('x', {}, row({ permission: 'missing', question: 'unproven', plan: 'unsupported' })).interactions).toBeUndefined()
  })

  it('advertises no interactions for Exo, which runs its tools without asking', async () => {
    const { ExoBackend } = await import('../src/backends/exo.js')
    expect(new ExoBackend({ bin: '/nonexistent/exo', timeoutMs: 1_000 } as never).nativeCapabilities().interactions).toBeUndefined()
  })
})
