// The tarball consumers install: a clean export of one commit, built there (`npm run build` emits dist/, the JavaScript
// the package starts from), then `npm pack --ignore-scripts`. Braid's Bridge asset and tests/package.integration.mjs
// both come from this; a plain `npm pack` of an unbuilt tree ships a package that cannot start.
// Usage: node scripts/pack.mjs [commit, default HEAD] [destination directory, default .], from a checkout whose
// dependencies are installed (the build uses its TypeScript). Prints npm pack's JSON.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [commit = 'HEAD', destination = '.'] = process.argv.slice(2)
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const source = mkdtempSync(join(tmpdir(), 'cli-bridge-pack-'))
try {
  execFileSync('sh', ['-c', 'git archive --format=tar "$1" | tar -x -C "$2"', 'pack', commit, source], { stdio: ['ignore', 2, 2] })
  // Nothing under node_modules is packed; the link only lends the build its toolchain and type packages.
  symlinkSync(resolve('node_modules'), join(source, 'node_modules'), 'dir')
  execFileSync(npm, ['run', 'build'], { cwd: source, stdio: ['ignore', 2, 2] })
  unlinkSync(join(source, 'node_modules'))
  process.stdout.write(execFileSync(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', resolve(destination)],
    { cwd: source, maxBuffer: 16 * 1024 * 1024 }))
} finally {
  rmSync(source, { recursive: true, force: true })
}
