import { existsSync } from 'node:fs'

/**
 * A Bridge module by its path under src/, without extension. The packed package starts from dist/, the JavaScript
 * scripts/pack.mjs builds into it, so a start compiles nothing. A checkout, or an install of a commit's source tarball,
 * has no dist/ and runs src/ through tsx; `pnpm run build` in a checkout writes a dist/ that wins until it is removed.
 */
export async function load(path) {
  const built = new URL(`./dist/${path}.js`, import.meta.url)
  if (existsSync(built)) return import(built.href)
  return (await import('tsx/esm/api')).tsImport(`./src/${path}.ts`, import.meta.url)
}
