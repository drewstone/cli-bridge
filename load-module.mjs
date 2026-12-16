import { existsSync } from 'node:fs'

/**
 * Imports one Bridge module. A packed install ships the compiled tree (`pnpm build` writes `dist/`) and starts from it
 * with no TypeScript compiler. A source tree, such as a git or codeload pin or a checkout before `pnpm build`, has no
 * `dist/` and runs the TypeScript source through tsx, which that consumer installs: tsx is an optional peer dependency.
 */
export async function loadModule(compiled, source) {
  if (existsSync(compiled)) return import(compiled.href)
  let tsx
  try {
    tsx = await import('tsx/esm/api')
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    throw Object.assign(new Error('this cli-bridge has no compiled dist/ and no tsx to run its TypeScript source', { cause: error }),
      { code: 'BRIDGE_NOT_BUILT', fix: 'pnpm build' })
  }
  return tsx.tsImport(source.href, import.meta.url)
}
