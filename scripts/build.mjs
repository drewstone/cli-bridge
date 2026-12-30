// Compiles src/ to dist/, the tree a packed install starts from with no TypeScript compiler (load-module.mjs). A Bridge
// module loads its JavaScript shims and Python helpers by a path beside itself, so every file under src/ that is not
// TypeScript is copied to the same place under dist/. The published declarations stay as committed (`pnpm build:types`).
import { execFileSync } from 'node:child_process'
import { cpSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
rmSync(join(root, 'dist'), { recursive: true, force: true })
execFileSync(join(root, 'node_modules/.bin/tsc'), ['--project', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' })
cpSync(join(root, 'src'), join(root, 'dist'), {
  recursive: true,
  filter: (source) => statSync(source).isDirectory() || !source.endsWith('.ts'),
})
