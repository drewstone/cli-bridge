import type { AgentProfile } from '@tangle-network/agent-interface'
import { matchesOpenCodeTool } from './opencode-tool-selector.mjs'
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

function confirms(rules: NativeRule[], tool: string, requireDeny: boolean): boolean {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!
    if (!matchesOpenCodeTool(rule.permission, tool)) continue
    if (rule.action === 'allow' || (requireDeny && rule.action !== 'deny')) return false
    if (rule.pattern === '*') return true
  }
  return false
}

/** Verify the agent's own policy as well as the session's last-applied rules. */
export function opencodeConfirmsPolicy(agents: unknown, sessionRules: unknown = [], denies: OpenCodeDenyRule[], review: boolean): boolean {
  if (!Array.isArray(agents) || !agents.length || !isRuleset(sessionRules)) return false
  if (!denies.every(rule => confirms(sessionRules, rule.permission, true))) return false
  return agents.every(agent => {
    if (typeof agent?.name !== 'string' || !agent.name || !isRuleset(agent.permission)) return false
    const effective = [...agent.permission, ...sessionRules]
    if (!denies.every(rule => confirms(agent.permission, rule.permission, true))) return false
    return !review || ['edit', 'bash', 'task'].every(tool => confirms(agent.permission, tool, false) && confirms(effective, tool, false))
  })
}

export function opencodeDelegatesWithDenials(denies: OpenCodeDenyRule[]): boolean {
  return denies.length > 0 && !denies.some(rule => rule.permission === 'task')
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
  return undefined
}
