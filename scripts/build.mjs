// Compiles src/ to dist/, the tree a packed install starts from with no TypeScript compiler (load-module.mjs), then
// emits the package declarations. A Bridge module loads its JavaScript shims and Python helpers by a path beside
// itself, so every file under src/ that is not TypeScript is copied to the same place under dist/.
import { execFileSync } from 'node:child_process'
import { cpSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = (project) => execFileSync(join(root, 'node_modules/.bin/tsc'), ['--project', project], { cwd: root, stdio: 'inherit' })

rmSync(join(root, 'dist'), { recursive: true, force: true })
tsc('tsconfig.build.json')
cpSync(join(root, 'src'), join(root, 'dist'), {
  recursive: true,
  filter: (source) => statSync(source).isDirectory() || !source.endsWith('.ts'),
})
tsc('tsconfig.package.json')
await import('./package-types.mjs')
