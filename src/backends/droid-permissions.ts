import type { AgentProfile } from '@tangle-network/agent-interface'
import type { ProfilePermissionPath } from './types.js'

/** Droid's concrete names on the stream-jsonrpc wire. Task inherits the session's tool ceiling. */
export const DROID_READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob', 'LS', 'AskUser', 'ExitSpecMode', 'Task']
export const DROID_DISABLED_WRITE_TOOLS = ['Create', 'Edit', 'ApplyPatch', 'Execute']

export function droidHoldsReadOnlyTools(settings: Record<string, unknown> | undefined): boolean {
  const allowed = settings?.restrictToolIds
  const disabled = settings?.disabledToolIds
  return Array.isArray(allowed) && allowed.length > 0 && allowed.every(tool => DROID_READ_ONLY_TOOLS.includes(tool))
    && Array.isArray(disabled) && DROID_DISABLED_WRITE_TOOLS.every(tool => disabled.includes(tool))
}

export function droidProfilePermissionRejection(profile: AgentProfile, path: ProfilePermissionPath): string | undefined {
  const unsupported = 'factory-droids cannot enforce the requested agent_profile permissions'
  if (path !== 'retained' && path !== 'chat') return unsupported
  if (Object.keys(profile.subagents ?? {}).length || Object.keys(profile.modes ?? {}).length || profile.seats?.length
    || Object.keys(profile.mcp ?? {}).length || profile.resources?.agents?.length) return unsupported
  const denied = new Set<string>()
  for (const [name, value] of Object.entries(profile.permissions ?? {})) {
    if (value !== 'deny') return unsupported
    denied.add(name)
  }
  for (const [name, value] of Object.entries(profile.tools ?? {})) {
    if (value) return unsupported
    denied.add(name)
  }
  const writes = ['edit', 'write', 'apply_patch']
  const shells = ['bash', 'shell']
  if ([...denied].some(tool => !writes.includes(tool) && !shells.includes(tool))) return unsupported
  return writes.some(tool => denied.has(tool)) && shells.some(tool => denied.has(tool))
    ? undefined : unsupported
}
