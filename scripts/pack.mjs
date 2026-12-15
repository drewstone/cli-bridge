// The tarball consumers install: a clean export of one commit (or an unpacked source tree, such as a commit's GitHub
// source tarball), built there (`npm run build` emits dist/, the JavaScript the package starts from), then
// `npm pack --ignore-scripts`. Braid's Bridge asset and tests/package.integration.mjs both come from this; a plain
// `npm pack` of an unbuilt tree ships a package that runs its TypeScript through tsx at every start (`npm publish`
// builds first, through prepublishOnly).
// Usage: node scripts/pack.mjs [commit or source directory, default HEAD] [destination directory, default .], from a
// checkout whose dependencies are installed (the build uses its TypeScript). A source directory may be that checkout
// itself: its node_modules and .git are not copied. Prints npm pack's JSON.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const [from = 'HEAD', destination = '.'] = process.argv.slice(2)
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const source = mkdtempSync(join(tmpdir(), 'cli-bridge-pack-'))
try {
  if (existsSync(from) && statSync(from).isDirectory()) {
    cpSync(from, source, { recursive: true, filter: (path) => !['node_modules', '.git'].includes(basename(path)) })
  }
  else execFileSync('sh', ['-c', 'git archive --format=tar "$1" | tar -x -C "$2"', 'pack', from, source], { stdio: ['ignore', 2, 2] })
  // Nothing under node_modules is packed; the link only lends the build its toolchain and type packages.
  symlinkSync(resolve('node_modules'), join(source, 'node_modules'), 'dir')
  execFileSync(npm, ['run', 'build'], { cwd: source, stdio: ['ignore', 2, 2] })
  unlinkSync(join(source, 'node_modules'))
  process.stdout.write(execFileSync(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', resolve(destination)],
    { cwd: source, maxBuffer: 16 * 1024 * 1024 }))
} finally {
  rmSync(source, { recursive: true, force: true })
}
