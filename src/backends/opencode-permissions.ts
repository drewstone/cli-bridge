import type { AgentProfile } from '@tangle-network/agent-interface'
import type { ProfilePermissionPath } from './types.js'

export type OpenCodeDenyRule = { permission: string; pattern: '*'; action: 'deny' }

const nativeTools = new Set(['bash', 'edit', 'task', 'read', 'glob', 'grep', 'webfetch', 'websearch', 'question', 'plan_exit', 'skill', 'todowrite'])

function nativePermission(tool: string): string | undefined {
  const name = tool.toLowerCase()
  if (['write', 'multiedit', 'apply_patch'].includes(name)) return 'edit'
  return nativeTools.has(name) ? name : undefined
}

function entries(scope: Pick<AgentProfile, 'permissions' | 'tools'>): [string, unknown][] {
  return [...Object.entries(scope.permissions ?? {}),
    ...Object.entries(scope.tools ?? {}).filter(([, enabled]) => enabled === false).map(([tool]): [string, string] => [tool, 'deny'])]
}

export function opencodeProfileDenies(profile: AgentProfile | null): OpenCodeDenyRule[] {
  const tools = new Set<string>()
  for (const [tool, action] of entries(profile ?? {})) {
    const permission = nativePermission(tool)
    if (action === 'deny' && permission) tools.add(permission)
  }
  return Array.from(tools, permission => ({ permission, pattern: '*', action: 'deny' }))
}

type NativeRule = { permission: string; pattern: string; action: 'allow' | 'ask' | 'deny' }

function isRuleset(value: unknown): value is NativeRule[] {
  return Array.isArray(value) && value.every(rule => rule && typeof rule.permission === 'string' &&
    typeof rule.pattern === 'string' && ['allow', 'ask', 'deny'].includes(rule.action))
}

function reviewed(rules: NativeRule[]): boolean {
  const lastFirst = rules.toReversed()
  return ['edit', 'bash', 'task'].every(tool => {
    for (const rule of lastFirst) {
      const exact = rule.permission === tool || rule.permission === '*'
      if (!exact && !/[*?]/u.test(rule.permission)) continue
      if (rule.action === 'allow') return false
      if (exact && rule.pattern === '*') return true
    }
    return false
  })
}

/** Session rules follow agent rules. A newly delegated session inherits the parent's denials. */
export function opencodeReviewsEffects(agents: unknown, sessionRules: unknown = []): boolean {
  if (!Array.isArray(agents) || agents.length === 0 || !isRuleset(sessionRules)) return false
  const inherited = sessionRules.filter(rule => rule.action === 'deny' || rule.permission === 'external_directory')
  return agents.every(agent => isRuleset(agent?.permission) && reviewed([...agent.permission, ...sessionRules])
    && (inherited.length === sessionRules.length || reviewed([...agent.permission, ...inherited])))
}

export function opencodePermissionRejection(profile: AgentProfile, path: ProfilePermissionPath, version?: string): string | undefined {
  if (path !== 'retained' || !version?.split(/\s+/u).includes('1.19.6')) {
    return 'OpenCode needs a fresh retained session on version 1.19.6 to enforce these profile permissions'
  }
  const scopes = [...Object.values(profile.subagents ?? {}), ...Object.values(profile.modes ?? {}), ...(profile.seats ?? [])]
  if (scopes.some(scope => entries(scope).some(([, action]) => action !== 'allow'))) {
    return 'OpenCode cannot enforce the requested permissions for individual agents, modes or seats'
  }
  for (const [tool, action] of entries(profile)) {
    if (action !== 'allow' && (action !== 'deny' || !nativePermission(tool))) {
      return 'OpenCode cannot enforce this profile permission in a retained session'
    }
  }
  if (!opencodeProfileDenies(profile).some(rule => rule.permission === 'task')) {
    return 'OpenCode needs the profile to deny delegation (task) to enforce these permissions in a shared native store'
  }
  return undefined
}
