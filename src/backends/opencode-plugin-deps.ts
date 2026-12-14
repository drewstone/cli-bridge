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
 * own plugin that imports `@opencode-ai/plugin` still resolves through the link. Any failure leaves both directories
 * as they were, and OpenCode installs as before.
 */
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const PLUGIN_PACKAGE = '@opencode-ai/plugin'
const INSTALL_TIMEOUT_MS = 120_000
const VERSION_TIMEOUT_MS = 15_000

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

function run(file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeout: number; cwd?: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { ...options, maxBuffer: 1 << 20, windowsHide: true }, (error, stdout) => {
      if (error) reject(error)
      else resolve(String(stdout))
    })
  })
}

const versions = new Map<string, Promise<string | undefined>>()

/** The installed OpenCode's version, read once per binary; undefined when it does not answer. */
function opencodeVersion(bin: string): Promise<string | undefined> {
  let pending = versions.get(bin)
  if (pending === undefined) {
    pending = run(bin, ['--version'], { env: process.env, timeout: VERSION_TIMEOUT_MS })
      .then((out) => /^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/u.exec(out.trim())?.[0])
      .catch(() => undefined)
    versions.set(bin, pending)
  }
  return pending
}

/** npm beside the node running the bridge first, then npm on PATH. */
function npmCommand(): string {
  const beside = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm')
  return existsSync(beside) ? beside : 'npm'
}

const installs = new Map<string, Promise<boolean>>()

/** Installs the plugin package OpenCode wants into its global config directory, once per directory and version. */
function ensureGlobalPluginPackage(dir: string, version: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const key = `${dir}\0${version}`
  let pending = installs.get(key)
  if (pending === undefined) {
    pending = (async () => {
      if (pluginPackageReady(dir)) return true
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        await run(npmCommand(), ['install', '--prefix', dir, '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund',
          '--loglevel=error', `${PLUGIN_PACKAGE}@${version}`], { env: { ...env, npm_config_update_notifier: 'false' }, timeout: INSTALL_TIMEOUT_MS, cwd: dir })
      } catch {
        // OpenCode installs it itself, as it always has.
      }
      return pluginPackageReady(dir)
    })()
    installs.set(key, pending)
    // A failed install is retried by the next turn rather than remembered.
    void pending.then((ready) => { if (!ready) installs.delete(key) })
  }
  return pending
}

/**
 * Prepares OpenCode's config directories before the bridge starts it with `env`: the global one gets the plugin
 * package once, and the turn's private one (OPENCODE_CONFIG_DIR, which the bridge creates fresh) links to it. Returns
 * whether OpenCode will find nothing to install in either.
 */
export async function prepareOpencodePluginPackage(bin: string, childEnv: NodeJS.ProcessEnv): Promise<boolean> {
  const env = { ...process.env, ...childEnv }
  const version = await opencodeVersion(bin)
  if (version === undefined) return false
  const global = opencodeGlobalConfigDir(env)
  if (!(await ensureGlobalPluginPackage(global, version, env))) return false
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
