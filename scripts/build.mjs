// The JavaScript the packed package runs: src/**/*.ts compiled to dist/ by tsc, and every other file under src/ (the
// .mjs shims and .py launchers that modules reach through new URL(..., import.meta.url)) copied beside it, so each
// relative path a module resolves holds in dist/ as it does in src/.
// Usage: node scripts/build.mjs, from the package root (pnpm run build).
import { execFileSync } from 'node:child_process'
import { cpSync, rmSync, statSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
execFileSync('node_modules/.bin/tsc', ['--project', 'tsconfig.build.json'], { stdio: 'inherit' })
cpSync('src', 'dist', { recursive: true, filter: (path) => statSync(path).isDirectory() || !path.endsWith('.ts') })
