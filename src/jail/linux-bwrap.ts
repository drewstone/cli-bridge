/** Linux namespace jail. The shared path policy owns filesystem grants. */
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { subreaperHelper } from '../executors/subreaper.js'
import { hookMounts } from './linux-hook-mounts.js'
import { prepareEgress } from './egress.js'
import { prepareLinuxPaths, whichPath, type LinuxPathRule } from './linux-paths.js'
import { canonicalizeJailPath, isWithin, OFFLINE_SHELL, type JailBackend, type JailSpec, type JailWrap } from './types.js'
export { toolchainReadPaths, isSafeReadPath } from './linux-paths.js'
const BWRAP_BIN = 'bwrap'

export class LinuxBwrapJail implements JailBackend {
  readonly name = 'bwrap'
  readonly networkCapability = 'namespace' as const
  isAvailable(): boolean {
    return process.platform === 'linux' && !!whichPath(BWRAP_BIN) && canRunUnprivileged()
  }
  async wrap(bin: string, args: string[], spec: JailSpec): Promise<JailWrap> {
    const policy = await prepareLinuxPaths(bin, spec)
    let egress: Awaited<ReturnType<typeof prepareEgress>> | undefined
    try {
      egress = await prepareEgress(spec)
      const argv = ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net']
      // Keep mount ordering: /tmp is private before explicit paths reappear.
      if (spec.readConfine) argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
      const mounts = hookMounts(policy)
      for (const path of mounts.paths) {
        argv.push(path.writable ? '--bind' : path.optional ? '--ro-bind-try' : '--ro-bind', path.source, path.destination)
        if (!spec.readConfine && path.source === '/') argv.push('--proc', '/proc', '--dev', '/dev')
      }
      for (const [alias, target] of mounts.links) argv.push('--symlink', target, alias)
      argv.push(...egress.bwrapArgs)
      if (spec.offlineTools?.isolateShell) {
        const script = (file: string) => fileURLToPath(new URL('../executors/' + file, import.meta.url))
        argv.push(
          '--ro-bind', subreaperHelper(), '/run/cli-bridge/subreaper',
          '--ro-bind', process.execPath, '/run/cli-bridge/node',
          '--ro-bind', script('descendants.mjs'), '/run/cli-bridge/descendants.mjs',
          '--ro-bind', script('command-shell.mjs'), '/run/cli-bridge/command-shell.mjs',
          '--symlink', 'command-shell.mjs', OFFLINE_SHELL,
          '--setenv', 'SHELL', OFFLINE_SHELL,
        )
      }
      for (const [key, value] of Object.entries({ ...egress.env, ...policy.env })) argv.push('--setenv', key, value)
      argv.push('--chdir', spec.projectDir, '--die-with-parent', ...egress.prefix, bin, ...args)
      const activeEgress = egress
      const hostSocketsClosed = spec.readConfine && !await holdsHostSocket(policy.paths)
      // --unshare-pid makes bwrap the reaper of the command, which runs as PID 2 and
      // reaches the Bridge only as bwrap's exit status: 134 for a SIGABRT death.
      return { bin: BWRAP_BIN, args: argv, effectiveHome: policy.root, effectiveNativeStore: policy.effectiveNativeStore,
        exitStatusCarriesSignal: true,
        ...(hostSocketsClosed && { hostSocketsClosed: true as const }),
        cleanup: async () => { try { await activeEgress.cleanup() } finally { await policy.cleanup() } } }
    } catch (error) { try { await egress?.cleanup() } finally { await policy.cleanup() }; throw error }
  }
}

/**
 * Whether a granted path is a socket, overlaps /run, or holds a bound socket. What can't be read or placed counts
 * as yes.
 */
async function holdsHostSocket(paths: readonly LinuxPathRule[]): Promise<boolean> {
  try {
    const granted = paths.flatMap(({ source }) => {
      const found = statSync(source, { throwIfNoEntry: false })
      return !found || found.isFile() ? [] : [{ path: canonicalizeJailPath(source), socket: found.isSocket() }]
    })
    if (granted.some(({ path, socket }) => socket || isWithin('/run', path) || isWithin(path, '/run'))) return true
    // The name follows seven columns. An abstract one starts with @ and has no place in the filesystem.
    const bound = new Set<string>()
    for (const row of (await readFile('/proc/net/unix', 'utf8')).split('\n').slice(1)) {
      const name = /^(?:\S+ +){7}([^@].*)$/u.exec(row)?.[1]
      if (name) bound.add(name)
    }
    const within = (name: string) => granted.some(({ path }) => name.startsWith(`${path}/`))
    return [...bound].some((name) => !name.startsWith('/') || within(name) || within(canonicalizeJailPath(name)))
  } catch {
    return true
  }
}

let probed: boolean | undefined
function canRunUnprivileged(): boolean {
  if (probed !== undefined) return probed
  try {
    const r = spawnSync(BWRAP_BIN, ['--unshare-user', '--ro-bind', '/', '/', '--', 'true'], {
      timeout: 5000,
      stdio: 'ignore',
    })
    probed = r.status === 0
  } catch {
    probed = false
  }
  return probed
}
