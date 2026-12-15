// The other two ways a package leaves this repository, beside the release cut that packs a commit (package.integration):
// scripts/pack.mjs on a source directory whose dependencies are installed, and `npm publish` from a checkout. Both must
// ship dist/, the JavaScript the Bridge starts from.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

const execute = promisify(execFile)
const repo = resolve(import.meta.dirname, '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const command = (program, args, cwd) => execute(program, args, { cwd, timeout: 240_000, maxBuffer: 32 * 1024 * 1024 })

/** A clean export of HEAD in a new temporary directory, removed after the test. */
async function exportHead(context, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  context.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  await mkdir(source)
  await command('sh', ['-c', 'git archive --format=tar HEAD | tar -x -C "$1"', 'export', source], repo)
  return { root, source }
}

test('scripts/pack.mjs packs a source directory that has its own node_modules', { timeout: 300_000 }, async (context) => {
  const { root, source } = await exportHead(context, 'cli-bridge-pack-dir-')
  // A checkout with dependencies installed, as `node scripts/pack.mjs .` sees it.
  await mkdir(join(source, 'node_modules', 'installed-dependency'), { recursive: true })
  await writeFile(join(source, 'node_modules', 'installed-dependency', 'package.json'), '{"name":"installed-dependency"}\n')
  const packed = JSON.parse((await command(process.execPath, ['scripts/pack.mjs', source, root], repo)).stdout)[0]
  const paths = packed.files.map((file) => file.path)
  assert.ok(paths.includes('dist/server.js'), 'the tarball ships dist/server.js')
  assert.equal(paths.some((path) => path.startsWith('node_modules/')), false, 'the source directory\'s node_modules is not packed')
})

test('npm publish builds dist/ in the publishing checkout and ships it', { timeout: 300_000 }, async (context) => {
  const { source } = await exportHead(context, 'cli-bridge-publish-')
  // The publish workflow's checkout: dependencies installed, nothing built.
  await symlink(join(repo, 'node_modules'), join(source, 'node_modules'), 'dir')
  // A version no registry holds, and a registry nothing listens on: the dry run must neither collide nor reach out.
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  await writeFile(join(source, 'package.json'), `${JSON.stringify({ ...manifest, version: '0.0.0-publish-paths' }, null, 2)}\n`)
  const { stdout, stderr } = await command(npm, ['publish', '--dry-run', '--json', '--registry', 'http://127.0.0.1:9/'], source)
  assert.ok(existsSync(join(source, 'dist', 'server.js')), 'prepublishOnly built dist/ in the publishing checkout')
  const start = stdout.search(/^\{/mu)
  const parsed = start >= 0 ? JSON.parse(stdout.slice(start)) : {}
  const entry = parsed.files ? parsed : Object.values(parsed)[0] ?? {}
  const paths = (entry.files ?? []).map((file) => file.path)
  assert.ok(paths.includes('dist/server.js') || /npm notice .*\sdist\/server\.js$/mu.test(stderr),
    `the published tarball ships dist/server.js: ${stdout.slice(-600)} ${stderr.slice(-600)}`)
})
