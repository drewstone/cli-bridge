/**
 * OpenCode installs `@opencode-ai/plugin` into every config directory it loads, and a turn that loads any plugin
 * waits for all of those installs before it starts (opencode 1.19.6: config/config.ts, plugin/index.ts). The bridge
 * gives every turn a plugin (`cli-bridge-signals.js`) and a fresh private config directory, so on a clean machine the
 * first turn waited for two cold installs by OpenCode's embedded installer: 208 s, against 9.9 s for the same turn
 * with no plugin, and 8.8 s with both directories already holding the package (beelink2 gate
 * beelink2-2e8cb45f2bca8dfb35992fbee2590dc4, 2026-12-14). The npm CLI installs the same package in 3.5 s.
 *
 * So before it starts OpenCode, the bridge installs the package once into OpenCode's global config directory with
 * npm, the same package.json, package-lock.json and node_modules OpenCode writes there itself, and points each turn's
 * private config directory at that install. OpenCode skips a directory whose node_modules exists and whose lock
 * holds every declared dependency (opencode core/src/npm.ts, `Npm.install`), so it installs nothing, and a profile's
 * own plugin that imports `@opencode-ai/plugin` still resolves through the link. OpenCode handles an incomplete install.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN_PACKAGE = '@opencode-ai/plugin'
const INSTALL_TIMEOUT_MS = 120_000

/** OpenCode's global config directory for a child environment, as xdg-basedir resolves it. */
export function opencodeGlobalConfigDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return join(xdg ? xdg : join(env.HOME?.trim() || homedir(), '.config'), 'opencode')
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function names(value: unknown): string[] {
  return value !== null && typeof value === 'object' ? Object.keys(value) : []
}

/** Whether OpenCode would install nothing in `dir`: the plugin package is present and the lock holds every declared dependency. */
export function pluginPackageReady(dir: string): boolean {
  if (!existsSync(join(dir, 'node_modules', ...PLUGIN_PACKAGE.split('/'), 'package.json'))) return false
  const lockRoot = (readJson(join(dir, 'package-lock.json'))?.packages as Record<string, unknown> | undefined)?.['']
  if (lockRoot === undefined) return false
  const root = lockRoot as Record<string, unknown>
  const locked = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((key) => names(root[key])))
  const manifest = readJson(join(dir, 'package.json')) ?? {}
  const declared = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((key) => names(manifest[key]))
  return [...declared, PLUGIN_PACKAGE].every((name) => locked.has(name))
}

/** npm beside the node running the bridge first, then npm on PATH. */
function npmCommand(): string {
  const beside = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm')
  return existsSync(beside) ? beside : 'npm'
}

interface Install {
  ready: Promise<boolean>
  stop: AbortController
  listings: number
  requested: boolean
}

const installs = new Map<string, Install>()

/** At most one npm writer per global directory, even when two embedded Bridges share a home. */
function installation(dir: string, version: string, env: NodeJS.ProcessEnv): Install {
  const previous = installs.get(dir)
  if (previous && !previous.stop.signal.aborted) return previous
  const stop = new AbortController()
  async function prepare(): Promise<boolean> {
    // A new listing can arrive while the last instance is shutting down.
    if (previous) await previous.ready
    if (stop.signal.aborted) return false
    if (pluginPackageReady(dir)) return true
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      await new Promise<void>((resolve) => {
        const npm = spawn(npmCommand(), ['install', '--prefix', dir, '--save-exact', '--ignore-scripts', '--no-audit',
          '--no-fund', '--loglevel=error', `${PLUGIN_PACKAGE}@${version}`], {
          env: { ...env, npm_config_update_notifier: 'false' }, timeout: INSTALL_TIMEOUT_MS, cwd: dir,
          signal: stop.signal, windowsHide: true, stdio: 'ignore',
        })
        // An abort reports an error before the writer exits. Only close means the home can be removed.
        npm.on('error', () => {})
        npm.once('close', () => resolve())
      })
    } catch {
      // OpenCode installs the package itself if npm was unavailable.
    }
    return !stop.signal.aborted && pluginPackageReady(dir)
  }
  const ready = prepare().finally(() => {
    if (installs.get(dir)?.stop === stop) installs.delete(dir)
  })
  const work = { ready, stop, listings: 0, requested: false }
  installs.set(dir, work)
  return work
}

const versionPattern = /^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/u

/** Start once per home and version during model discovery. Turns and other Bridges can join the same writer. */
export class OpencodePluginWarmup {
  private readonly listings = new Map<string, Install>()
  private closing?: Promise<void>

  start(version: string | undefined): void {
    if (this.closing || version === undefined || !versionPattern.test(version)) return
    const dir = opencodeGlobalConfigDir(process.env)
    const key = `${dir}\0${version}`
    if (this.listings.has(key)) return
    const work = installation(dir, version, process.env)
    work.listings++
    this.listings.set(key, work)
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    const pending: Promise<boolean>[] = []
    for (const work of this.listings.values()) {
      if (--work.listings !== 0) continue
      if (!work.requested) work.stop.abort()
      pending.push(work.ready)
    }
    this.listings.clear()
    this.closing = Promise.all(pending).then(() => undefined)
    return this.closing
  }
}

/**
 * Prepares OpenCode's config directories before the bridge starts OpenCode `version` with `childEnv`: the global one
 * gets the plugin package once, and the turn's private one (OPENCODE_CONFIG_DIR, which the bridge creates fresh) links
 * to it. Returns whether OpenCode will find nothing to install in either. An unknown version changes nothing.
 */
export async function prepareOpencodePluginPackage(version: string | undefined, childEnv: NodeJS.ProcessEnv): Promise<boolean> {
  if (version === undefined || !versionPattern.test(version)) return false
  const env = { ...process.env, ...childEnv }
  const global = opencodeGlobalConfigDir(env)
  const work = installation(global, version, env)
  work.requested = true
  if (!(await work.ready)) return false
  const own = env.OPENCODE_CONFIG_DIR?.trim()
  if (!own || own === global || !existsSync(own)) return true
  // A directory that already declares or installs dependencies is the profile's; OpenCode installs those itself.
  if (existsSync(join(own, 'package.json')) || existsSync(join(own, 'node_modules'))) return pluginPackageReady(own)
  // The link goes last: a node_modules without its lock would send OpenCode's installer through it into the global one.
  const created: string[] = []
  try {
    for (const file of ['package.json', 'package-lock.json']) {
      copyFileSync(join(global, file), join(own, file))
      created.push(join(own, file))
    }
    symlinkSync(join(global, 'node_modules'), join(own, 'node_modules'), 'dir')
  } catch {
    for (const path of created) rmSync(path, { force: true })
    return false
  }
  return pluginPackageReady(own)
}
