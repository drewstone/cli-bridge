import { execFileSync } from 'node:child_process'
import { expect } from 'vitest'
import { opencodeGlobalConfigDir, pluginPackageReady, prepareOpencodePluginPackage } from '../src/backends/opencode-plugin-deps.js'

/** Prepare a fresh OpenCode home as the Bridge's model listing does. Without it OpenCode's own installer runs first, a
 * minute or more in each fresh home (src/backends/opencode-plugin-deps.ts). */
export async function prepareOpencodeHome(bin: string, env: NodeJS.ProcessEnv): Promise<void> {
  const version = execFileSync(bin, ['--version'], { encoding: 'utf8', env: { ...process.env, ...env } }).trim()
  await prepareOpencodePluginPackage(version, env)
  expect(pluginPackageReady(opencodeGlobalConfigDir({ ...process.env, ...env })), "npm installed OpenCode's plugin package").toBe(true)
}
