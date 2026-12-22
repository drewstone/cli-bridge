/**
 * OpenCode's read-only answers (credential list, catalog, resolved configuration) and the sharing of them.
 *
 * This module loads without the server. The `cli-bridge` command starts the model listing's reads from it before it
 * loads anything else: a read takes 1.5 to 2.6 s whatever it prints, and the server takes longer than that to load.
 */

import { createHash } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { nativeIdentifier, nativeJson as decode, nativeObject as object } from './lib/native-state.js'
import { probeNativeStatus, type NativeStatus } from './lib/native-status.js'

export type OpenCodeProbe = (args: readonly string[]) => Promise<NativeStatus>

/** OpenCode's resolved configuration, read without external plugins. */
export const OPENCODE_CONFIG_READ = ['debug', 'config', '--pure'] as const

/**
 * OpenCode's whole catalog as it loads without external plugins: every listed `<provider>/<model>` id, each followed by
 * its row (price, endpoint, status). Its ids say which providers OpenCode would start a turn on, and a provider's rows
 * say which of its models are free, so one process answers what `models <provider> --verbose --pure` and
 * `models --pure` answered in two. Each costs 1.5 s and 2.9 CPU-seconds whatever it prints (OpenCode 1.19.6, Tangle
 * Sandbox, 2026-12-15), and the second started only after the first had answered.
 */
export const OPENCODE_CATALOG_READ = ['models', '--verbose', '--pure'] as const

/** OpenCode's reads for its routes in the model listing: the model list and resolved config, then the credential list
 * and the priced catalog that describing the routes repeats. One round: describing a free route starts no read after these. */
export const OPENCODE_LISTING_READS: ReadonlyArray<readonly string[]> = [['models'], OPENCODE_CONFIG_READ, ['auth', 'list', '--pure'], OPENCODE_CATALOG_READ]

/**
 * The logical cores a host needs before the listing's reads start beside other work: the health probes, and the
 * server's own load. The four reads burn 8.8 CPU-seconds (2.9 for each of the two catalogs, 1.5 for each of the
 * others). On a Tangle Sandbox's 8 cores, beside the probes, a new machine's listing was ready 1.9 s after `/health`;
 * behind the probes on 4 of those cores 3.2 s, and on 2 of them 3.9 s (2026-12-15).
 */
export const LISTING_READS_AHEAD_CORES = 8

/**
 * Reads are shared for ten seconds between callers with the same binary, arguments, directory and environment, and
 * joined while one runs. `/v1/models` describes each OpenCode route with the same reads, one route at a time: unshared,
 * a Sandbox's 13 routes took 33.7 s, past a first-run client's 10 s discovery bound. A read that timed out, was aborted
 * or did not start is not kept.
 *
 * The share is the process's, not this module's. A source run loads the server through tsx, which gives each import its
 * own copy of every module, so the copy the `cli-bridge` command started reads from is not the copy the listing asks.
 */
type SharedReads = Map<string, { at: number; result: Promise<NativeStatus> }>
const SHARED_READS = Symbol.for('@tangle-network/cli-bridge/opencode-reads')
const openCodeReads: SharedReads = (globalThis as unknown as Record<symbol, SharedReads | undefined>)[SHARED_READS] ??= new Map()
const OPENCODE_READ_SHARE_MS = 10_000

/** A row is about 1.1 KiB, and provider keys in the environment list hundreds of them; every provider OpenCode knows is 8 MiB. */
const OPENCODE_READ_MAX_BYTES = 16 * 1024 * 1024

/** A bounded OpenCode read with the sharing above; seat inventory and the model route use the same identity. */
export function openCodeReader(bin: string, options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }): OpenCodeProbe {
  // OpenCode opens SQLite even for auth and model inventory; keep that transient state out of any real session.
  const env = { ...options.env, OPENCODE_DB: ':memory:' }
  const cwd = options.cwd ?? process.cwd()
  return (args) => {
    const key = createHash('sha256').update(JSON.stringify([bin, args, cwd, Object.entries(env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)])).digest('hex')
    const now = Date.now()
    for (const [entry, { at }] of openCodeReads) if (now - at >= OPENCODE_READ_SHARE_MS) openCodeReads.delete(entry)
    const shared = openCodeReads.get(key)
    if (shared) return shared.result
    const result = probeNativeStatus(bin, args,
      { timeoutMs: options.timeoutMs, signal: options.signal, cwd: options.cwd, env, maxOutputBytes: OPENCODE_READ_MAX_BYTES })
    const entry = { at: now, result }
    openCodeReads.set(key, entry)
    void result.then((read) => {
      if (typeof read.code !== 'number' && openCodeReads.get(key) === entry) openCodeReads.delete(key)
      else entry.at = Date.now()
    }, () => { if (openCodeReads.get(key) === entry) openCodeReads.delete(key) })
    return result
  }
}

/**
 * Starts the listing's reads for a Bridge that is about to load: the `cli-bridge` command, configured by its
 * environment, on a host with cores to spare for them. The listing's first read asks with the same binary, directory
 * and environment and joins these; with any other it reads for itself. Only a Bridge told to serve OpenCode starts
 * them: one that names no backends finds out which runners are signed in first. `signal` stops them when the start fails.
 */
export function startListingReads(signal?: AbortSignal): void {
  const backends = process.env.BRIDGE_BACKENDS?.split(',').map((name) => name.trim())
  if (!backends?.includes('opencode') || availableParallelism() < LISTING_READS_AHEAD_CORES) return
  const opencode = openCodeReader(process.env.OPENCODE_BIN ?? 'opencode', { cwd: process.cwd(), env: process.env, timeoutMs: 15_000, signal })
  for (const args of OPENCODE_LISTING_READS) void opencode(args)
}

/** The providers OpenCode's own resolved configuration declares, and its configured default model. */
export interface OpenCodeConfig {
  model?: string
  /** `key`: the provider's resolved options carry a non-empty `apiKey`. The key itself never leaves `readOpenCodeConfig`. */
  providers: Map<string, { key: boolean }>
}

export const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')

/**
 * OpenCode's own answer for its effective configuration (`opencode debug config`): every config layer and `{env:...}`
 * reference resolved the way a turn resolves them. A Tangle Sandbox writes its provider there (an OpenAI-compatible
 * Router endpoint whose key is an environment reference), so no credential store entry exists for it.
 */
export async function readOpenCodeConfig(probe: OpenCodeProbe): Promise<OpenCodeConfig> {
  const providers = new Map<string, { key: boolean }>()
  const read = await probe(OPENCODE_CONFIG_READ)
  if (read.code !== 0) return { providers }
  let config: Record<string, unknown>
  try {
    const text = stripAnsi(read.stdout)
    config = decode(text.slice(text.indexOf('{')))
  } catch { return { providers } }
  for (const [id, entry] of Object.entries(object(config.provider))) {
    if (nativeIdentifier(id) !== id || id.includes('/')) continue
    const key = object(object(entry).options).apiKey
    providers.set(id, { key: typeof key === 'string' && !!key.trim() })
  }
  return { model: nativeIdentifier(config.model), providers }
}
