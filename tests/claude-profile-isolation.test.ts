import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { applyWorkspacePlan, materializeProfile } from '@tangle-network/agent-profile-materialize'
import { provisionProfileWorkspace } from '../src/backends/profile-support.js'
import { ClaudeBackend } from '../src/backends/claude.js'
import type { ChatRequest } from '../src/backends/types.js'
import type { Spawner } from '../src/executors/types.js'
import type { SessionRecord } from '../src/sessions/store.js'

function session(req: ChatRequest, cwd: string, receipt: unknown): SessionRecord {
  return { externalId: req.session_id!, backend: 'claude-code', internalId: 'native-session', cwd, turns: 1, createdAt: 1, lastUsedAt: 1, metadata: { agent_profile: req.agent_profile, profile_materialization: receipt } }
}

describe('Claude profiles in a shared task workspace', () => {
  it('keeps distinct native tool settings isolated while sharing exact skills and task files', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'claude-profile-isolation-'))
    const request = (sessionId: string, skill: string, tools: Record<string, boolean>): ChatRequest => ({
      session_id: sessionId,
      model: 'claude-code/anthropic/claude-sonnet-5',
      messages: [{ role: 'user', content: 'Read PAYLOAD.txt' }],
      agent_profile: {
        name: sessionId,
        tools,
        resources: {
          skills: [{ kind: 'inline', name: 'method', content: `---\nname: method\ndescription: Research method\n---\n${skill}\n` }],
          files: [{ path: 'PAYLOAD.txt', resource: { kind: 'inline', name: 'payload', content: 'shared evidence\n' } }],
        },
      },
    })
    const plans: Array<ReturnType<typeof provisionProfileWorkspace>> = []
    const apply = (request: ChatRequest, retained: SessionRecord | null = null) => {
      const result = provisionProfileWorkspace(request, retained, 'claude-code', cwd)
      plans.push(result)
      return result
    }
    const path = (plan: ReturnType<typeof apply>) => plan.flags[plan.flags.indexOf('--settings') + 1]!
    try {
      const root = request('root-session', 'ROOT', { Read: true, Write: true })
      const child = request('child-session', 'ROOT', { Read: true })
      const first = apply(root)
      const second = apply(child)
      expect(readFileSync(join(cwd, '.claude/skills/method/SKILL.md'), 'utf8')).toContain('ROOT')
      expect(readFileSync(path(first), 'utf8')).not.toBe(readFileSync(path(second), 'utf8'))
      expect(readFileSync(join(cwd, 'PAYLOAD.txt'), 'utf8')).toBe('shared evidence\n')
      const retained = session(root, cwd, root.profile_materialization_receipt)
      for (const next of [apply({ ...root }, retained), apply(root)]) {
        expect(next.workspacePlanDigest).toBe(first.workspacePlanDigest)
        expect(readFileSync(path(next), 'utf8')).toBe(readFileSync(path(first), 'utf8'))
      }
      expect(new Set(plans.map(path)).size).toBe(plans.length)
      for (const plan of plans) expect(path(plan).startsWith(cwd + '/')).toBe(false)
      expect(root.profile_materialization_receipt?.effectiveProfileDigest).not.toBe(child.profile_materialization_receipt?.effectiveProfileDigest)
      // A skill the materializer recorded is replaced on re-apply (agent-profile-materialize 1.1.72); an edited one is refused.
      writeFileSync(join(cwd, '.claude/skills/method/SKILL.md'), 'agent edit\n')
      expect(() => provisionProfileWorkspace(request('conflicting-child', 'CHILD', { Read: true }), null, 'claude-code', cwd)).toThrow(/Refusing to replace/u)
    } finally {
      for (const plan of plans) plan.cleanup?.()
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('preserves a retained session plan from before settings isolation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'claude-retained-settings-'))
    try {
      const req: ChatRequest = { session_id: 'existing', model: 'claude-code/anthropic/sonnet', messages: [], agent_profile: { name: 'existing', tools: { Read: true } } }
      const oldPlan = materializeProfile(req.agent_profile!, 'claude-code', { skip: ['mcp'] })
      const oldReceipt = applyWorkspacePlan(oldPlan, cwd)
      const before = readFileSync(join(cwd, '.tangle/claude-settings.json'), 'utf8')
      const child: ChatRequest = { ...req, session_id: 'new-child', agent_profile: { name: 'new-child', tools: { Read: true, Write: true } } }
      provisionProfileWorkspace(child, null, 'claude-code', cwd).cleanup?.()
      const result = provisionProfileWorkspace(req, session(req, cwd, oldReceipt), 'claude-code', cwd)
      expect(result.workspacePlanDigest).toBe(oldReceipt.workspacePlanDigest)
      expect(result.flags).toContain('.tangle/claude-settings.json')
      expect(readFileSync(join(cwd, '.tangle/claude-settings.json'), 'utf8')).toBe(before)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('launches both profiles through ClaudeBackend with their own settings and the same cwd', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'claude-settings-spawn-'))
    const launches: string[][] = []
    const script = `
      const fs = require('node:fs')
      const args = process.argv.slice(1)
      const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'))
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:'native-session'}))
      console.log(JSON.stringify({type:'assistant',message:{id:'msg',content:[{type:'text',text:JSON.stringify({cwd:process.cwd(),allow:settings.permissions.allow})}]}}))
      console.log(JSON.stringify({type:'result',subtype:'success',session_id:'native-session',usage:{input_tokens:1,output_tokens:1},total_cost_usd:0}))
    `
    const spawner: Spawner = async (_bin, args, opts) => {
      launches.push(args)
      const child = spawn(process.execPath, ['-e', script, '--', ...args], { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
      return { child, release() {}, spawnError: () => null }
    }
    const backend = new ClaudeBackend({ bin: 'claude', harness: 'claude-code', timeoutMs: 0, spawner })
    try {
      const profiles: Record<string, boolean>[] = [{ Read: true, Write: true }, { Read: true }]
      for (const tools of profiles) {
        const req: ChatRequest = { cwd, session_id: `session-${launches.length}`, mode: 'byob', model: 'claude-code/anthropic/sonnet', messages: [{ role: 'user', content: 'inspect settings' }], agent_profile: { name: `profile-${launches.length}`, tools } }
        let text = ''
        for await (const delta of backend.chat(req, null, new AbortController().signal)) text += delta.content ?? ''
        const observed = JSON.parse(text)
        expect(observed.cwd).toBe(realpathSync(cwd))
        expect(observed.allow).toEqual(Object.keys(tools))
      }
      for (const args of launches) expect(existsSync(args[args.indexOf('--settings') + 1]!)).toBe(false)
      expect(launches[0]).not.toContain('--bare')
      expect(launches[1]).not.toContain('--plugin-dir')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('launches a profile turn without the host user layer or auto-memory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'claude-host-isolation-'))
    const launches: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = []
    const script = `
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:'native-session'}))
      console.log(JSON.stringify({type:'result',subtype:'success',session_id:'native-session'}))
    `
    const spawner: Spawner = async (_bin, args, opts) => {
      launches.push({ args, env: opts.env ?? {} })
      const child = spawn(process.execPath, ['-e', script], { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
      return { child, release() {}, spawnError: () => null }
    }
    const backend = new ClaudeBackend({ bin: 'claude', harness: 'claude-code', timeoutMs: 0, spawner })
    // A bridge started from inside a Claude Code session inherits that session's identity.
    const parentSession = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/parent.sock' }
    const saved = Object.fromEntries(Object.keys(parentSession).map((key) => [key, process.env[key]]))
    writeFileSync(join(cwd, 'CLAUDE.md'), '@AGENTS.md\n', { mode: 0o600 })
    Object.assign(process.env, parentSession)
    try {
      const req: ChatRequest = {
        cwd,
        session_id: 'host-isolation',
        mode: 'byob',
        model: 'claude-code/anthropic/sonnet',
        messages: [{ role: 'user', content: 'hello' }],
        agent_profile: { name: 'isolated', tools: { Read: true }, resources: { instructions: 'Profile instructions.' } },
      }
      for await (const _delta of backend.chat(req, null, new AbortController().signal)) { /* drain */ }
      const [launch] = launches
      expect(readFileSync(join(cwd, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n')
      expect(existsSync(join(cwd, '.tangle'))).toBe(false)
      expect(launch!.args.filter(arg => arg === '--append-system-prompt')).toHaveLength(1)
      expect(launch!.args[launch!.args.indexOf('--append-system-prompt') + 1]).toContain('Profile instructions.')
      expect(launch!.args.slice(launch!.args.indexOf('--setting-sources'), launch!.args.indexOf('--setting-sources') + 2))
        .toEqual(['--setting-sources', 'project,local'])
      expect(launch!.args).toContain('--strict-mcp-config')
      // The profile's generated settings ride --settings, which no setting source excludes.
      expect(launch!.args).toContain('--settings')
      expect(launch!.args).not.toContain('--bare')
      expect(launch!.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
      for (const key of Object.keys(parentSession)) expect(launch!.env[key], key).toBeUndefined()
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
