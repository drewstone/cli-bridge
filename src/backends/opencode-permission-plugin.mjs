// OpenCode runs this hook after it merges native config files, including agent markdown.
import { readFileSync } from 'node:fs'
import { matchesOpenCodeTool } from './opencode-tool-selector.mjs'

export default async function permissionModes() {
  const denied = JSON.parse(readFileSync(new URL('./denied-tools.json', import.meta.url), 'utf8'))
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

  return {
    config: async (config) => {
      config.permission = tighten(config.permission)
      for (const agent of Object.values(config.agent ?? {})) {
        agent.permission = tighten(agent.permission, config.permission)
      }
    },
  }
}
