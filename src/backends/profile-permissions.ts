import type { AgentProfile } from '@tangle-network/agent-interface'
import { assertWorkspacePlanSupported, materializeProfile } from '@tangle-network/agent-profile-materialize'
import { BackendError, type Backend, type ProfilePermissionPath } from './types.js'

type PermissionScope = Pick<AgentProfile, 'permissions' | 'tools'>

function restrictedField(scope: PermissionScope): 'permissions' | 'tools' | undefined {
  if (Object.values(scope.permissions ?? {}).some(rule => typeof rule === 'string'
    ? rule !== 'allow' : Object.values(rule).some(value => value !== 'allow'))) return 'permissions'
  if (Object.values(scope.tools ?? {}).includes(false)) return 'tools'
  return undefined
}

export function assertProfilePermissions(
  backend: Pick<Backend, 'name' | 'profilePermissionRejection'>, profile: AgentProfile | null | undefined, path: ProfilePermissionPath,
): void {
  if (!profile) return
  const scopes = [profile, ...Object.values(profile.subagents ?? {}), ...Object.values(profile.modes ?? {}), ...(profile.seats ?? [])]
  const field = scopes.map(restrictedField).find(value => value !== undefined)
  if (!field) return
  const reason = backend.profilePermissionRejection
    ? backend.profilePermissionRejection(profile, path)
    : `backend ${backend.name} cannot enforce agent_profile.${field} for this session`
  if (reason !== undefined) throw new BackendError(reason, 'capability_denied', undefined, { providerDispatch: 'not_started' })
}

export function materializedProfilePermissions(harness: 'claude-code' | 'pi' | 'codex'): NonNullable<Backend['profilePermissionRejection']> {
  return (profile, path) => {
    if (Object.keys(profile.subagents ?? {}).length || Object.keys(profile.modes ?? {}).length
      || (profile.resources?.agents?.length ?? 0) > 0 || (profile.seats?.length ?? 0) > 1) {
      return `backend ${harness} cannot enforce agent_profile permissions across the requested agents, modes or seats`
    }
    if (harness === 'claude-code' && path !== 'retained' && Object.values(profile.permissions ?? {}).some(rule =>
      rule === 'ask' || (typeof rule === 'object' && Object.values(rule).includes('ask')))) {
      return `backend ${harness} requires a retained session for agent_profile permission prompts`
    }
    try {
      const plan = materializeProfile({ tools: profile.tools, permissions: profile.permissions }, harness, {
        binds: harness === 'codex' ? ['codex.exec-rules'] : [],
      })
      assertWorkspacePlanSupported(plan)
    } catch (error) {
      return `backend ${harness} cannot enforce agent_profile permissions: ${error instanceof Error ? error.message : String(error)}`
    }
    return undefined
  }
}
