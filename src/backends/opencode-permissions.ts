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

/** Verify the effect rules OpenCode reports after merging its configuration and each native agent's rules. */
export function opencodeReviewsEffects(agents: unknown, denies: readonly OpenCodeDenyRule[]): boolean {
  if (!Array.isArray(agents) || agents.length === 0) return false
  return agents.every(agent => Array.isArray(agent?.permission) && ['edit', 'bash', 'task'].every(tool => {
    if (denies.some(rule => rule.permission === tool)) return true
    for (const rule of agent.permission.toReversed()) {
      if (!rule || typeof rule.permission !== 'string' || typeof rule.pattern !== 'string') return false
      const exact = rule.permission === tool || rule.permission === '*'
      if (!exact && !/[*?]/u.test(rule.permission)) continue
      if (rule.action !== 'ask' && rule.action !== 'deny') return false
      if (exact && rule.pattern === '*') return true
    }
    return false
  }))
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
