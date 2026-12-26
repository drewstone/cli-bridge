import { snapshotAgentProfile } from '@tangle-network/agent-interface'
import { assertWorkspacePlanSupported, HARNESS_LAUNCH_MATERIALIZE_OPTIONS, materializeProfile } from '@tangle-network/agent-profile-materialize'
import type { Backend } from './types.js'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function fieldName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.\-*]/g, '?').slice(0, 100)
}

export function profilePermissionRefusal(backend: Backend, profile: unknown, delegated = false): string | undefined {
  const root = record(profile)
  const parentRule = Object.entries(record(root.permissions)).find(([, mode]) => mode !== 'allow')
  const parentTool = Object.entries(record(root.tools)).find(([, enabled]) => enabled === false)
  const harness = delegated ? undefined : backend.nativeProfilePermissions
  const refuse = (field: string) => `Backend ${backend.name} cannot enforce agent_profile.${field} on this route. Select a runner that supports this permission mode.`
  let restricted = parentRule && `permissions.${fieldName(parentRule[0])}`
  if (!harness && restricted) return refuse(restricted)
  for (const [kind, values] of [
    ['subagents', record(root.subagents)], ['modes', record(root.modes)],
    ['seats', Array.isArray(root.seats) ? root.seats : []],
  ] as const) {
    for (const [name, child] of Object.entries(values)) {
      const nested = record(child)
      const path = `${kind}.${fieldName(name)}`
      for (const [tool, mode] of Object.entries(record(nested.permissions))) {
        const field = `${path}.permissions.${fieldName(tool)}`
        if ((!harness && mode !== 'allow') || ((parentRule || parentTool) && mode !== 'deny') ||
          (kind === 'seats' && mode !== 'allow')) return refuse(field)
        if (mode !== 'allow') restricted ??= field
      }
      if ((parentRule || parentTool) && Object.values(record(nested.tools)).includes(true)) {
        return refuse(`${path}.tools`)
      }
    }
  }
  if (!harness || !restricted) return undefined
  try {
    const { name, permissions, tools, subagents, modes, mcp } = snapshotAgentProfile(profile)
    const plan = materializeProfile({ name, permissions, tools, subagents, modes, mcp }, harness,
      { ...HARNESS_LAUNCH_MATERIALIZE_OPTIONS[harness], skip: ['mcp'] })
    assertWorkspacePlanSupported(plan)
  } catch {
    return refuse(restricted)
  }
  return undefined
}
