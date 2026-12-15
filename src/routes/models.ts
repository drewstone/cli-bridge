/**
 * GET /v1/models — OpenAI-compatible model listing. Reports every
 * registered backend's harness prefix + known model aliases under it.
 *
 * Scheme: every id is `<harness>/<model>`. A caller routing through
 * tangle-router prefixes with `bridge/`; a direct cli-bridge call
 * skips that prefix.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { Hono } from 'hono'
import { boundedProbe, resolveHealthProbeTimeoutMs } from '../backends/health.js'
import { authSourcesFor, backendHome } from '../jail/auth-preserve.js'
import type { BackendRegistry } from '../backends/registry.js'
import type { ProfileCatalog } from '../profiles/loader.js'
import { discoverModels, parseOpencodeModels, parsePiModels, type ModelSpec } from '../lib/model-discovery.js'
import { OPENCODE_CATALOG_READ, OPENCODE_CONFIG_READ, openCodeReader, readOpenCodeConfig, type LocalSeat } from '../local-seats.js'

import type { ModelEntry } from '../model-entry.js'
type CatalogRow = Omit<ModelEntry, 'authentication'>

const ALIASES: Record<string, readonly ModelSpec[]> = {
  'claude-code': ['sonnet', 'opus', 'haiku'].map((id) => ({ id })),
  'kimi-code': ['kimi-for-coding', 'kimi-k2.6'].map((id) => ({ id })),
  claudish: ['openrouter@deepseek/deepseek-r1', 'google@gemini-2.0-flash', 'zai@glm-4.6'].map((id) => ({ id })),
  grok: [{ id: 'default', note: "the session's listed `default` model (Cursor's Auto under a Cursor key), else the configured one; grok/<model> (or cursor/<model>) selects one grok lists for the session" }],
  codex: [{ id: 'default', note: 'native no-override wire route; concrete native model required for a canonical seat' }],
}

// The opencode/pi catalogs are discovered live from each CLI's own model list
// (see lib/model-discovery.ts). These curated arrays are the never-empty
// FALLBACK seed used when discovery fails, and they also define which provider
// prefixes are routable. OpenCode adds its own `opencode` tier (OpenCode lists only
// the free models without a key) and each provider its resolved configuration
// declares, such as a Tangle Sandbox's Router endpoint; other providers OpenCode
// detects from the environment stay out.
const OPENCODE_MODELS: ReadonlyArray<ModelSpec> = [
  { id: 'kimi-for-coding/k3', note: 'Kimi K3 via the Kimi Code subscription' },
  { id: 'zai-coding-plan/glm-5.3', note: 'GLM 5.3 via the Z.ai coding plan' },
  { id: 'zai-coding-plan/glm-5-turbo', note: 'GLM 5 Turbo via the Z.ai coding plan' },
  { id: 'deepseek/deepseek-v4-pro' },
  { id: 'deepseek/deepseek-flash', note: 'DeepSeek V4.1 Flash; deepseek-v4-flash is a retired alias' },
  // The router seed makes tangle-router a routable opencode provider, so a host
  // whose direct provider account is unfunded can still reach the same model.
  { id: 'tangle-router/deepseek/deepseek-v4.1-flash', note: 'DeepSeek V4.1 Flash via opencode → tangle-router (TANGLE_API_KEY required)' },
]

const PI_MODELS: ReadonlyArray<ModelSpec> = [
  { id: 'deepseek/deepseek-v4-pro', note: 'DeepSeek V4 Pro via pi' },
  { id: 'deepseek/deepseek-v4-flash', note: 'DeepSeek V4 Flash via pi' },
  { id: 'deepseek/deepseek-v4.1-flash', note: 'DeepSeek V4.1 Flash via pi → tangle-router' },
  { id: 'moonshot/kimi-k2.5', note: 'Moonshot Kimi K2.5 via pi' },
  { id: 'moonshot/kimi-k2.6', note: 'Moonshot Kimi K2.6 via pi' },
  { id: 'moonshot/kimi-k2-thinking', note: 'Moonshot Kimi K2 Thinking via pi' },
  { id: 'kimi-for-coding-oauth/kimi-k2.6', note: 'Kimi K2.6 via pi kimi-for-coding-oauth extension' },
  { id: 'openai-codex/gpt-5.3-codex-spark', note: 'GPT-5.3 Codex Spark via pi openai-codex extension' },
  { id: 'openai-codex/gpt-5.4', note: 'GPT-5.4 via pi openai-codex extension' },
  { id: 'openai-codex/gpt-5.4-mini', note: 'GPT-5.4 Mini via pi openai-codex extension' },
  { id: 'openai-codex/gpt-5.5', note: 'GPT-5.5 via pi openai-codex extension' },
  { id: 'openai-codex/gpt-5.6-luna', note: 'GPT-5.6 Luna via pi openai-codex extension' },
  { id: 'openai-codex/gpt-5.6-sol', note: 'GPT-5.6 Sol via pi openai-codex extension' },
  { id: 'openai-codex/gpt-5.6-terra', note: 'GPT-5.6 Terra via pi openai-codex extension' },
  { id: 'zai-coding-paas/glm-5.1', note: 'GLM 5.1 via pi zai-coding-paas extension' },
  { id: 'zai-coding-paas/glm-5-turbo', note: 'GLM 5 Turbo via pi zai-coding-paas extension' },
  { id: 'zai-coding-paas/glm-5', note: 'GLM 5 via pi zai-coding-paas extension' },
  { id: 'zai-glm/glm-4.7', note: 'GLM 4.7 via pi zai-glm (Anthropic-compat)' },
  { id: 'tangle-router/gemini-3-pro-preview', note: 'Gemini 3 Pro Preview via pi → tangle-router (TANGLE_API_KEY required)' },
  { id: 'tangle-router/gemini-2.5-flash-lite', note: 'Gemini 2.5 Flash Lite via pi → tangle-router (TANGLE_API_KEY required)' },
  { id: 'tangle-router/gpt-5-mini', note: 'GPT-5 Mini via pi → tangle-router (TANGLE_API_KEY required)' },
]

/** Routable provider prefixes = the distinct providers named in each fallback seed. */
const providersOf = (specs: readonly ModelSpec[]): string[] => [...new Set(specs.map((m) => m.id.split('/')[0]!))]
const OPENCODE_PROVIDERS = providersOf(OPENCODE_MODELS)
const PI_PROVIDERS = providersOf(PI_MODELS)

interface ModelCatalogDependencies {
  registry: BackendRegistry
  catalog?: ProfileCatalog
  opencodeBin?: string
  piBin?: string
  /** Each native runner's configured binary, by backend name. */
  bins?: Readonly<Record<string, string>>
  cwd?: string
  describe: (rows: readonly CatalogRow[], signal?: AbortSignal) => Promise<ModelEntry[]>
  /** The seat inventory `cli-bridge --seats --json` prints, read on this host with this Bridge's config and directory. */
  seats?: () => Promise<LocalSeat[]>
}

/** The HTTP and local consumers use identical route collection and native facts. */
export async function collectModels(deps: ModelCatalogDependencies, signal?: AbortSignal): Promise<ModelEntry[]> {
  return (await readModels(deps, signal)).models
}

async function readModels(deps: ModelCatalogDependencies, signal?: AbortSignal): Promise<{ models: ModelEntry[]; complete: boolean }> {
  signal?.throwIfAborted()
  const backends = deps.registry.all()
  // Every health probe first, then each ready backend's rows and descriptions side by side, in the registry's order.
  // A first-run client bounds this whole read (Braid: 10 s). On a host with few cores the probes never share the CPU
  // with OpenCode's catalog reads: run together on a Sandbox's two cores, one listing in three came back without
  // OpenCode's routes. With cores for both, the reads start now and a ready OpenCode's rows join them.
  if (availableParallelism() >= READS_BESIDE_PROBES_CORES && backends.some(({ name }) => name === 'opencode')) startOpenCodeReads(deps, signal)
  const health = await Promise.all(backends.map((backend) => boundedProbe(backend, resolveHealthProbeTimeoutMs(), signal)))
  signal?.throwIfAborted()
  const described = await Promise.all(backends.map(async (backend, index) => {
    if (health[index]!.state !== 'ready') return []
    const rows = await backendRows(deps, backend, signal)
    return rows.length ? deps.describe(rows, signal) : []
  }))
  signal?.throwIfAborted()
  // A probe that failed or timed out may pass on the next read; a missing binary is the host's state, however its probe
  // reads. The host executor starts a runner through `/bin/sh`, so one that is not installed exits 127 and reads `error`:
  // with Braid's four backends and only OpenCode installed, no listing was complete, and the next request probed again
  // (0.7 s), then read everything again once OpenCode's reads were no longer shared (5.6 s; Tangle Sandbox, 2026-12-15).
  return { models: described.flat(), complete: health.every(({ state }, index) => state !== 'error' || notInstalled(deps.bins?.[backends[index]!.name])) }
}

/** No file answers to `bin`: an absolute path, or a bare name in each PATH directory. The fingerprint holds both. */
function notInstalled(bin: string | undefined): boolean {
  if (!bin || process.platform === 'win32') return false
  if (isAbsolute(bin)) return !existsSync(bin)
  return !bin.includes('/') && !(process.env.PATH ?? '').split(delimiter).some((directory) => directory && existsSync(join(directory, bin)))
}

/** A listing answers without a refresh for LISTING_FRESH_MS; until LISTING_MAX_AGE_MS it answers while one runs. */
const LISTING_FRESH_MS = 30_000
const LISTING_MAX_AGE_MS = 10 * 60_000

/**
 * GET /v1/models answers from the last listing while the native state is as that listing's read left it. A fresh read
 * took 5 to 11 s in a Tangle Sandbox, and Braid gives each discovery 10 s. A read is shared and runs to completion,
 * so a client that gave up and asks again joins it. Admission reads native state afresh before every dispatch, so
 * a reused listing never admits a route.
 *
 * A runner's first read changes that state itself: OpenCode creates its config directory and `opencode.jsonc` in a new
 * home, so a listing kept under the state its read started from is never the state the next request finds. A listing
 * therefore answers for the state its read left, and one whose state moved while it was read is read again, in the
 * background, the first time it is reused: a sign-in during that read may be in the state and not in the listing.
 *
 * `warm` starts the first read before any client asks. A client's first act is this listing, and its read is one round
 * of OpenCode processes (1.5 to 2.6 s each) that no request has to wait out from its own arrival. A request joins that
 * first read whatever the state is by then: nothing was listed before it.
 */
function createListing(deps: ModelCatalogDependencies): { get: () => Promise<ModelEntry[]>; warm: () => void } {
  type Listing = { from: string; fingerprint: string; started: number; first: boolean; moved: boolean; models: Promise<ModelEntry[]> }
  let current: Listing | undefined
  let reading: Listing | undefined
  const read = (fingerprint: string, first = false): Listing => {
    const listing: Listing = { from: fingerprint, fingerprint, started: Date.now(), first, moved: false, models: Promise.resolve([]) }
    listing.models = readModels(deps).then(({ models, complete }) => {
      listing.fingerprint = nativeStateFingerprint(deps)
      listing.moved = listing.fingerprint !== listing.from
      if (complete && (!current || current.started <= listing.started)) current = listing
      return models
    }).finally(() => { if (reading === listing) reading = undefined })
    reading = listing
    return listing
  }
  return {
    async get() {
      const fingerprint = nativeStateFingerprint(deps)
      const age = current ? Date.now() - current.started : Infinity
      if (current?.fingerprint === fingerprint && age < LISTING_MAX_AGE_MS) {
        if ((age >= LISTING_FRESH_MS || current.moved) && !reading) {
          current.moved = false
          read(fingerprint).models.catch(() => undefined)
        }
        return current.models
      }
      return (reading && (reading.first || reading.from === fingerprint) ? reading : read(fingerprint)).models
    },
    warm() {
      if (!current && !reading) read(nativeStateFingerprint(deps), true).models.catch(() => undefined)
    },
  }
}

/** Project files the runners read from the working directory. */
const PROJECT_CONFIG = ['opencode.json', 'opencode.jsonc', '.opencode', '.claude/settings.json', '.claude/settings.local.json',
  '.codex/config.toml', '.pi/settings.json']

/**
 * What a listing is read from, without starting a process: the environment and working directory, each registered runner's
 * credential and configuration files (the sources `authSourcesFor` copies into a jail), its project files, the
 * directories a login or an install adds an entry to (home, the XDG bases, each PATH directory), and a runner binary
 * configured by its path. A source with a file list is read by those files only: Codex writes temporary files into its
 * home on every read.
 */
function nativeStateFingerprint(deps: ModelCatalogDependencies): string {
  const hash = createHash('sha256')
  const stat = (path: string): void => {
    let state = 'absent'
    try {
      // A file counts by its content: OpenCode rewrites its unchanged configuration on every read.
      const found = statSync(path)
      state = found.isFile() && found.size <= 1 << 20 ? createHash('sha256').update(readFileSync(path)).digest('hex') : `${found.ino}:${found.size}:${found.mtimeMs}`
    } catch { /* An absent file is part of the state. */ }
    hash.update(`${path}\0${state}\n`)
  }
  const env = process.env, home = backendHome(), cwd = deps.cwd ?? process.cwd()
  hash.update(JSON.stringify([cwd, Object.entries(env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]))
  for (const directory of [home, join(home, '.config'), join(home, '.local/share'), env.XDG_CONFIG_HOME, env.XDG_DATA_HOME,
    env.CODEX_HOME && dirname(env.CODEX_HOME), env.PI_CODING_AGENT_DIR && dirname(env.PI_CODING_AGENT_DIR), cwd,
    ...(env.PATH ?? '').split(delimiter)]) if (directory) stat(directory)
  for (const file of PROJECT_CONFIG) stat(join(cwd, file))
  for (const bin of Object.values(deps.bins ?? {})) if (isAbsolute(bin)) stat(bin)
  for (const backend of deps.registry.all()) for (const { source, only } of authSourcesFor(backend.name)) {
    let entries: readonly string[] | undefined = only
    if (!entries) {
      try { entries = readdirSync(source, { withFileTypes: true }).filter((entry) => !entry.isDirectory()).map(({ name }) => name).sort() }
      catch { stat(source) }
    }
    for (const entry of entries ?? []) stat(join(source, entry))
  }
  return hash.digest('hex')
}

/** OpenCode's reads for its routes: the model list and resolved config, then the credential list and the priced
 * catalog that describing the routes repeats. One round: describing a free route starts no read after these. */
const OPENCODE_READS: ReadonlyArray<readonly string[]> = [['models'], OPENCODE_CONFIG_READ, ['auth', 'list', '--pure'], OPENCODE_CATALOG_READ]

/**
 * The logical cores a host needs before OpenCode's reads start beside the health probes. The four reads burn 8.8
 * CPU-seconds (2.9 for each of the two catalogs, 1.5 for each of the others). On a Tangle Sandbox's 8 cores, beside
 * the probes, a new machine's listing was ready 1.9 s after `/health`; behind the probes on 4 of those cores 3.2 s, and
 * on 2 of them 3.9 s (2026-12-15).
 */
const READS_BESIDE_PROBES_CORES = 8

/** OpenCode's reads start together; the model list, the config and the route descriptions join them (same binary,
 * directory and environment). */
function startOpenCodeReads(deps: ModelCatalogDependencies, signal?: AbortSignal): ReturnType<typeof openCodeReader> {
  const opencode = openCodeReader(deps.opencodeBin ?? 'opencode', { cwd: deps.cwd, env: process.env, timeoutMs: 15_000, signal })
  for (const args of OPENCODE_READS) void opencode(args)
  return opencode
}

async function backendRows(deps: ModelCatalogDependencies, backend: ReturnType<BackendRegistry['all']>[number], signal?: AbortSignal): Promise<CatalogRow[]> {
  const data: CatalogRow[] = []
  const add = (models: readonly ModelSpec[], prefix = `${backend.name}/`, providerSeparator?: '/' | '@'): void => {
    for (const model of models) data.push({ id: prefix + model.id, object: 'model', backend: backend.name,
      provider: providerSeparator ? model.id.split(providerSeparator)[0]! : null,
      ...(model.note ? { note: model.note } : {}) })
  }
  const name = backend.name
  const opencode = name === 'opencode' ? startOpenCodeReads(deps, signal) : undefined
  if (name === 'opencode' || name === 'pi') {
    const isPi = name === 'pi'
    const declared = opencode ? [...(await readOpenCodeConfig(opencode)).providers.keys()] : []
    signal?.throwIfAborted()
    add(await discoverModels(name, {
      bin: (isPi ? deps.piBin : deps.opencodeBin) ?? name,
      args: isPi ? ['--offline', '--list-models'] : ['models'],
      providers: isPi ? PI_PROVIDERS : [...new Set([...OPENCODE_PROVIDERS, 'opencode', ...declared])],
      parse: isPi ? parsePiModels : parseOpencodeModels,
      fallback: isPi ? PI_MODELS : OPENCODE_MODELS,
      ...(opencode ? { read: (args: readonly string[]) => opencode(args) } : {}),
    }, { cwd: deps.cwd, signal }), undefined, '/')
  } else if (name === 'sandbox') {
    add((deps.catalog?.list() ?? []).map((entry) => ({ id: entry.id,
      note: entry.profile.description ?? 'sandbox AgentProfile' })))
    data.push({ id: 'sandbox', object: 'model', backend: name, provider: null,
      note: 'inline profile mode — pass full AgentProfile in body field `agent_profile`' })
  } else add(ALIASES[name] ?? [], undefined, name === 'claudish' ? '@' : undefined)
  return data
}

/**
 * Mounts the listing; `warm` starts its first read now, for a Bridge whose client will ask for it at once.
 *
 * GET /v1/seats answers what `cli-bridge --seats --json` prints, from this process. A client that starts the Bridge
 * and that command side by side (Braid's first run) loads the server twice and runs OpenCode's credential, config and
 * catalog reads in both: three more OpenCode processes and 5.9 CPU-seconds. Here the inventory's OpenCode reads are the
 * listing's own while one runs or ended in the last ten seconds (the share in `openCodeReader`), so a start that asks
 * for both starts no OpenCode process for the seats. Every request reads login state afresh, as the command does;
 * requests that overlap share one read.
 */
export function mountModels(app: Hono, deps: ModelCatalogDependencies): { warm: () => void } {
  const listing = createListing(deps)
  app.get('/v1/models', async (c) => c.json({ object: 'list', data: await listing.get() }))
  const readSeats = deps.seats
  let seating: Promise<LocalSeat[]> | undefined
  if (readSeats) app.get('/v1/seats', async (c) => c.json(await (seating ??= readSeats().finally(() => { seating = undefined }))))
  return { warm: listing.warm }
}
