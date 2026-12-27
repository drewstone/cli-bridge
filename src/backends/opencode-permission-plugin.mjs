// OpenCode runs this hook after it merges native config files, including agent markdown.
import { readFileSync } from 'node:fs'
import { applyOpenCodePermissions } from './opencode-policy-config.mjs'

export default async function permissionModes() {
  const denied = JSON.parse(readFileSync(new URL('./denied-tools.json', import.meta.url), 'utf8'))
  return { config: async config => applyOpenCodePermissions(config, denied) }
}
