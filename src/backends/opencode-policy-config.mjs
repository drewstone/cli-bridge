import { matchesOpenCodeTool } from './opencode-tool-selector.mjs'

/** Apply the retained permission policy to OpenCode's resolved config. */
export function applyOpenCodePermissions(config, denied) {
  const tools = new Set(['edit', 'bash', 'task', ...denied])

  function rules(config) {
    return typeof config === 'string' ? { '*': config } : config ?? {}
  }

  function tighten(permission, inherited) {
    const own = rules(permission)
    const result = { ...own }
    for (const tool of tools) {
      // Deleting and re-inserting places the exact native rule after any existing wildcard.
      delete result[tool]
      if (denied.includes(tool)) {
        result[tool] = 'deny'
        continue
      }
      // An agent inherits its native defaults and the global rules. Only override its own
      // effect rules if it supplies some: a built-in agent may have additional limits.
      if (inherited && !Object.keys(own).some(selector => matchesOpenCodeTool(selector, tool))) continue
      const deniedPatterns = new Set()
      for (const layer of [rules(inherited), own]) {
        for (const [selector, entry] of Object.entries(layer)) {
          if (!matchesOpenCodeTool(selector, tool)) continue
          for (const [pattern, action] of Object.entries(rules(entry))) {
            if (action === 'deny') deniedPatterns.add(pattern)
          }
        }
      }
      result[tool] = deniedPatterns.has('*') ? 'deny' : deniedPatterns.size === 0 ? 'ask'
        : { '*': 'ask', ...Object.fromEntries([...deniedPatterns].map(pattern => [pattern, 'deny'])) }
    }
    return result
  }

  config.permission = tighten(config.permission)
  for (const agent of Object.values(config.agent ?? {})) {
    agent.permission = tighten(agent.permission, config.permission)
  }
}

/** Return only the policy changes to merge over the original process config. */
export function reviewedProjectConfig(resolved, original) {
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) throw new Error('Invalid resolved config')
  const ambient = original ? JSON.parse(original) : {}
  applyOpenCodePermissions(resolved, [])
  const effects = map => Object.fromEntries(['edit', 'bash', 'task'].filter(tool => Object.hasOwn(map, tool))
    .map(tool => [tool, map[tool]]))
  const map = value => typeof value === 'string' ? { '*': value } : value ?? {}
  const agent = Object.fromEntries(Object.entries(resolved.agent ?? {}).map(([name, config]) => {
    const existing = Object.hasOwn(ambient.agent ?? {}, name) ? ambient.agent[name] : {}
    return [name, { ...existing, permission: { ...map(existing.permission), ...effects(config.permission) } }]
  }))
  return JSON.stringify({ ...ambient, permission: { ...map(ambient.permission), ...effects(resolved.permission) },
    agent: { ...ambient.agent, ...agent } })
}
