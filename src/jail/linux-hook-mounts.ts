import { closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, statSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { LinuxPathRule, prepareLinuxPaths } from './linux-paths.js'

function copyTrackedFile(source: string, destination: string): void {
  try {
    linkSync(source, destination)
    if (!lstatSync(destination).isFile()) throw new Error('A tracked hook dependency changed file type')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EMLINK') throw error
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!fstatSync(fd).isFile()) throw new Error('A tracked hook dependency changed file type')
      copyFileSync(`/proc/self/fd/${fd}`, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    } finally { closeSync(fd) }
  }
}

/** Mount only files already approved by the shared hook policy. One bind per checkout
 * replaces the per-file arguments for that checkout. */
export function hookMounts(policy: Awaited<ReturnType<typeof prepareLinuxPaths>>) {
  const paths: LinuxPathRule[] = []
  const covered = new Set<string>()
  const stagedAliases = new Set<string>()
  // Ancestors must mount before nested hook repositories and all explicit grants.
  const trees = [...policy.hookTrees].sort(([a], [b]) => a.length - b.length)
  for (const [owner, files] of trees) {
    const view = join(policy.directory, `hook-tree-${paths.length}`)
    mkdirSync(view, { mode: 0o700 })
    const within = (location: string) => location.startsWith(owner + sep)
    const staged = (location: string) => join(view, relative(owner, location))
    for (const file of files) {
      const dest = staged(file)
      mkdirSync(dirname(dest), { recursive: true })
      try { copyTrackedFile(file, dest) } catch (error) {
        // The original --ro-bind-try omitted a tracked working file that disappeared.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      covered.add(file)
    }
    // Reserve destinations for any overlay that the original ordered mount plan grants.
    for (const rule of policy.paths) {
      if (!within(rule.destination) || files.has(rule.destination) || !existsSync(rule.source)) continue
      const dest = staged(rule.destination)
      if (statSync(rule.source).isDirectory()) mkdirSync(dest, { recursive: true })
      else if (!existsSync(dest)) {
        mkdirSync(dirname(dest), { recursive: true })
        closeSync(openSync(dest, 'wx', 0o000))
      }
    }
    for (const [child] of trees) if (within(child)) mkdirSync(staged(child), { recursive: true })
    for (const [alias, target] of policy.links) {
      if (!within(alias)) continue
      const dest = staged(alias)
      mkdirSync(dirname(dest), { recursive: true })
      symlinkSync(target, dest)
      stagedAliases.add(alias)
    }
    paths.push({ source: view, destination: owner, writable: false })
  }
  // Later explicit reads must still override any earlier writable parent.
  const overlays = policy.paths.filter((rule) => !policy.hookRules.has(rule) || !covered.has(rule.source))
  paths.push(...overlays)
  // Keep a link option when an original mount will cover the staged alias.
  const links = [...policy.links].filter(([alias]) =>
    !stagedAliases.has(alias) || overlays.some(({ destination }) => alias === destination || alias.startsWith(destination + sep)))
  return { paths, links }
}
