import { describe, it, expect, afterEach } from 'vitest'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWorkspacePlan, materializeProfile } from '@tangle-network/agent-profile-materialize'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { provisionProfileWorkspace } from '../src/backends/profile-support.js'
import type { ChatRequest } from '../src/backends/types.js'
import type { SessionRecord } from '../src/sessions/store.js'

const PROFILE: AgentProfile = {
  name: 'worker',
  prompt: {
    systemPrompt: 'Answer in as few words as possible.',
    instructions: ['STANDING BRIEF'],
  },
}

const request = (profile: AgentProfile = PROFILE): ChatRequest => ({
  model: 'claude-code/anthropic/haiku',
  messages: [{ role: 'user', content: 'work' }],
  agent_profile: structuredClone(profile) as ChatRequest['agent_profile'],
})

const sessionFor = (
  cwd: string,
  planDigest: string,
  profile: AgentProfile = PROFILE,
): SessionRecord => ({
  externalId: 'resume-test',
  backend: 'claude',
  internalId: 'internal-1',
  cwd,
  turns: 1,
  createdAt: Date.now(),
  lastUsedAt: Date.now(),
  metadata: {
    agent_profile: structuredClone(profile),
    profile_materialization: { workspacePlanDigest: planDigest },
  },
})

describe('resume re-materialization', () => {
  const roots: string[] = []
  const root = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-bridge-resume-'))
    roots.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const provision = (cwd: string, profile = PROFILE, retained: SessionRecord | null = null) => {
    const plan = provisionProfileWorkspace(request(profile), retained, 'claude-code', cwd)
    try {
      if (!plan.workspacePlanDigest) throw new Error('Missing Claude workspace plan receipt')
      const projectFile = plan.written.includes('CLAUDE.md')
      expect(plan.systemPrompt).toBe(PROFILE.prompt!.systemPrompt)
      return { digest: plan.workspacePlanDigest, addition: plan.appendSystemPrompt, projectFile }
    } finally { plan.cleanup?.() }
  }

  it('delivers the brief on every resume, including a different checkout, without creating a project file', () => {
    const cwd = root()
    const first = provision(cwd)
    expect(first.projectFile).toBe(false)
    expect(first.addition).toContain('STANDING BRIEF')
    const retained = sessionFor(cwd, first.digest)
    for (const target of [cwd, root()]) {
      expect(provision(target, PROFILE, retained)).toEqual(first)
      expect(existsSync(join(target, 'CLAUDE.md'))).toBe(false)
    }
  })

  it('changes the native brief without replacing the project instructions or appended memory', () => {
    const cwd = root()
    const path = join(cwd, 'CLAUDE.md')
    writeFileSync(path, '@AGENTS.md\n')
    const first = provision(cwd)
    appendFileSync(path, '- codeword: heliotrope\n')
    const original = '@AGENTS.md\n- codeword: heliotrope\n'
    expect(provision(cwd, PROFILE, sessionFor(cwd, first.digest))).toEqual(first)
    expect(readFileSync(path, 'utf8')).toBe(original)
    const swapped = { ...PROFILE, prompt: { ...PROFILE.prompt, instructions: ['A DIFFERENT BRIEF'] } }
    const next = provision(cwd, swapped, sessionFor(cwd, first.digest, swapped))
    expect(next.projectFile).toBe(false)
    expect(next.digest).not.toBe(first.digest)
    expect(next.addition).toContain('A DIFFERENT BRIEF')
    expect(next.addition).not.toContain('STANDING BRIEF')
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('resumes an exact file-based plan only in the original checkout and preserves its memory', () => {
    const cwd = root()
    const legacy = materializeProfile(PROFILE, 'claude-code', { skip: ['mcp'] })
    const old = applyWorkspacePlan(legacy, cwd)
    const path = join(cwd, 'CLAUDE.md')
    appendFileSync(path, '- codeword: heliotrope\n')
    const original = readFileSync(path, 'utf8')
    expect(original).toContain('STANDING BRIEF')
    const retained = sessionFor(cwd, old.workspacePlanDigest)
    const same = provision(cwd, PROFILE, retained)
    expect(same.projectFile).toBe(true)
    expect(same.digest).toBe(old.workspacePlanDigest)
    expect(same.addition ?? '').not.toContain('STANDING BRIEF')
    expect(readFileSync(path, 'utf8')).toBe(original)
    const other = root()
    const fresh = provision(other, PROFILE, retained)
    expect(fresh.projectFile).toBe(false)
    expect(fresh.digest).not.toBe(same.digest)
    expect(fresh.addition).toContain('STANDING BRIEF')
    expect(existsSync(join(other, 'CLAUDE.md'))).toBe(false)
  })

  // The 0.17.1 materializer did not mark its output. A body match alone cannot establish ownership.
  const digest017 = 'sha256:563c4e49848303d4bd8978720c24ff2ac2d054cdd8bde233b320fe17fe4701d6'
  it.each(['STANDING BRIEF\n', 'STANDING BRIEF\n- codeword: heliotrope\n'])(
    'preserves an unmarked pre-upgrade file byte-for-byte (%#)',
    (body) => {
      const cwd = root()
      const path = join(cwd, 'CLAUDE.md')
      writeFileSync(path, body)
      const resumed = provision(cwd, PROFILE, sessionFor(cwd, digest017))
      expect(resumed.projectFile).toBe(false)
      expect(resumed.digest).not.toBe(digest017)
      expect(resumed.addition).toContain('STANDING BRIEF')
      expect(readFileSync(path, 'utf8')).toBe(body)
    },
  )
})
