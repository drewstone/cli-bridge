import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cursorEnvironment, cursorPlanHasRoom } from './lib/cursor-auth.js'
import { join, resolve } from 'node:path'
import { findGitDir } from './jail/types.js'
import { loadConfig, localHarnesses, type Config } from './config.js'
import { backendHome } from './jail/auth-preserve.js'
import { probeNativeStatus, type NativeStatus } from './lib/native-status.js'
import { kapReady } from './backends/kimi-text-only.js'
import { killTree, killTreeSync } from './executors/process-tree.js'
import { nativeObject as object, nativeJson as decode, nativeIdentifier, readNativeState as state } from './lib/native-state.js'
import { readOpenCodeNativeAuth } from './lib/opencode-native-auth.js'
import {
  isNativeOpenCodeFreeModel, isNativeOpenCodeZaiPlanModel, openCodeCatalogModelIsFree, OPENCODE_ZAI_PLAN_PROVIDER, readOpenCodeCatalogModel,
} from './opencode-native-catalog.mjs'

/**
 * The harnesses seat inventory reads: the native ones, and Grok, which Cursor's CLI now runs. `grok whoami
 * --format json` answers as `cursor-agent status --format json` did; a Cursor key is the Bridge's own credential.
 */
const seatHarnesses = [
  ...localHarnesses,
  ['grok', 'grok', 'grok login, or enroll a Cursor key in CURSOR_API_KEY_FILE', ['whoami', '--format', 'json'], 'cursor'],
] as const

/** A missing runner's fix is its own install command; a consumer names no runner package itself. */
const installCommands: Partial<Record<LocalSeat['harness'], string>> = {
  'claude-code': 'npm install --global @anthropic-ai/claude-code',
  codex: 'npm install --global @openai/codex',
  opencode: 'npm install --global opencode-ai',
  'kimi-code': 'npm install --global @moonshot-ai/kimi-code',
  gemini: 'npm install --global @google/gemini-cli',
  pi: 'npm install --global @earendil-works/pi-coding-agent',
}

export interface LocalSeat {
  harness: typeof localHarnesses[number][1] | 'grok'
  provider: string | null
  /** Native configured default, never a served model identity. */
  defaultModel?: string
  status: 'authenticated' | 'configured' | 'signed_out' | 'missing' | 'unknown'
  /** `free`: the harness's own catalog prices this exact model at zero and it needs no credential. */
  authMode: 'subscription' | 'free' | 'api_key' | 'unknown'
  /** `plan_key`: the stored key belongs to a flat-rate plan in the Bridge's plan-keyed provider table; `authMode` is `subscription`. */
  credential?: 'plan_key'
  source: 'native_status' | 'native_store' | 'native_catalog'
  fix?: string
}

/**
 * Native provider ids of flat-rate coding plans that a subscription pays for and a plan key authenticates.
 * Their per-token API siblings (`zai`, `moonshotai`) are other providers. Named here, never inferred from a key.
 */
const PLAN_KEYED_PROVIDERS: ReadonlySet<string> = new Set([OPENCODE_ZAI_PLAN_PROVIDER, 'kimi-for-coding'])

export interface LocalSeatOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  model?: string
  flags?: readonly string[]
  /** Resolve this native provider only; omitted retains aggregate harness inventory. */
  provider?: string
  harnesses?: readonly LocalSeat['harness'][]
  config?: Config
  timeoutMs?: number
  signal?: AbortSignal
}

/** Query local login state without an inference, refresh, or credential in the returned value. */
export async function detectLocalSeats(options: LocalSeatOptions = {}): Promise<LocalSeat[]> {
  options.signal?.throwIfAborted()
  const env = options.env ?? process.env
  const config = options.config ?? loadConfig(env)
  const timeout = options.timeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 30_000) throw new Error('seat inventory timeoutMs must be between 1 and 30000')
  const probe = (bin: string, args: readonly string[], nativeEnv = env) => probeNativeStatus(bin, args, { timeoutMs: timeout, signal: options.signal, cwd: options.cwd, env: nativeEnv })
  const selected = seatHarnesses.filter(([, harness]) => !options.harnesses || options.harnesses.includes(harness))
  const results = await Promise.allSettled(selected.map(async ([key, harness, fix, args, provider]): Promise<LocalSeat | LocalSeat[]> => {
    const bin = config[`${key}Bin`]
    const nativeArgs = key === 'pi' && options.provider
      ? ['auth', 'check', '--provider', options.provider, ...(options.model ? ['--model', options.model] : []), '--json', '--no-refresh'] : args
    const fact: LocalSeat = { harness, provider: null, status: 'unknown', authMode: 'unknown',
      source: key === 'gemini' ? 'native_store' : 'native_status', fix }
    const native = await (key === 'claude' ? readClaudeNativeContext({ cwd: options.cwd ?? process.cwd(), env, flags: options.flags ?? [] }) : Promise.resolve().then(async () => ({ env: key === 'grok' ? await cursorEnvironment(env) : env, flags: [], settings: [] as Record<string, unknown>[] }))).catch(() => null)
    if (!native) return fact
    if (key === 'claude') {
      const { env, settings } = native
      fact.defaultModel = nativeIdentifier(env.ANTHROPIC_MODEL ?? settings.map((item) => item.model).findLast((value) => typeof value === 'string'))
      const fixFor = (key: string): string => settings.some((item) => object(item.env)[key] !== undefined) || process.env[key] !== env[key] ? 'claude auth status --json' : `unset ${key}`
      const credential = env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN' : env.ANTHROPIC_API_KEY?.trim() ? 'ANTHROPIC_API_KEY' : null
      const override = ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].find((key) => env[key]?.trim() && !['0', 'false', 'off'].includes(env[key]!.toLowerCase()))
      if (credential || override || settings.some((item) => typeof item.apiKeyHelper === 'string' && item.apiKeyHelper.trim())) return {
        ...fact, provider: override ? null : provider, status: 'configured', source: 'native_store',
        authMode: !override && credential === 'ANTHROPIC_API_KEY' ? 'api_key' : 'unknown',
        fix: credential ? fixFor(credential) : override ? fixFor(override) : 'claude auth status --json',
      }
    }
    // OpenCode opens SQLite even for auth and model inventory. Admission runs before the jail prepares the persistent
    // session database, and these queries need only config and credentials; openCodeReader keeps that state in memory.
    const opencode = openCodeReader(bin, { cwd: options.cwd, env: native.env, timeoutMs: timeout, signal: options.signal })
    // Inventory reads the configuration and the catalog whatever the credential list says, so all three start together.
    // In three rounds, one after another, `cli-bridge --seats` took 8.4 to 8.7 s on a new machine; together 5.7 to 5.9 s,
    // 3.3 s of it the command's own start (Tangle Sandbox, 8 cores, 2026-12-15).
    if (key === 'opencode' && !options.provider) for (const args of [OPENCODE_CONFIG_READ, OPENCODE_CATALOG_READ]) void opencode(args)
    const result = key === 'opencode' ? await opencode([...native.flags, ...nativeArgs]) : await probe(bin, [...native.flags, ...nativeArgs], native.env)
    if (result.code === 'ENOENT') {
      delete fact.fix
      return { ...fact, status: 'missing', ...(installCommands[harness] ? { fix: installCommands[harness] } : {}) }
    }
    // Inventory omits fixes for configured rows; a provider-scoped read keeps the next command.
    const settle = (seat: LocalSeat): LocalSeat => {
      if (seat.status === 'authenticated' || seat.status === 'configured' && !options.provider) delete seat.fix
      return seat
    }
    try {
      if (key === 'grok') {
        const auth = decode(result.stdout)
        const signedIn = result.code === 0 && auth.isAuthenticated === true
        // An enrolled token is the plan's own headless credential only while its plan reading shows room.
        const plan = !!native.env.CURSOR_API_KEY && await cursorPlanHasRoom(env)
        fact.provider = native.env.CURSOR_API_KEY ? 'cursor' : signedIn ? 'xai' : null
        fact.status = native.env.CURSOR_API_KEY ? plan && signedIn ? 'authenticated' : 'configured'
          : signedIn ? 'authenticated' : auth.isAuthenticated === false ? 'signed_out' : 'unknown'
        if (native.env.CURSOR_API_KEY) fact.source = 'native_store'
        fact.authMode = native.env.CURSOR_API_KEY ? plan ? 'subscription' : 'api_key' : 'unknown'
        if (plan) fact.credential = 'plan_key'
      } else if (key === 'claude' && (result.code === 0 || result.code === 1)) {
        const auth = decode(result.stdout)
        fact.provider = auth.apiProvider === 'firstParty' ? provider : null
        if (auth.loggedIn === false) fact.status = 'signed_out'
        if (result.code === 0 && auth.loggedIn === true) {
          fact.status = 'authenticated'
          fact.authMode = native.env.ANTHROPIC_AUTH_TOKEN ? 'unknown'
            : auth.authMethod === 'claude.ai' || auth.authMethod === 'oauth_token' && !!native.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ? 'subscription'
            : auth.authMethod === 'api_key' ? 'api_key' : 'unknown'
        }
      } else if (key === 'codex') {
        const output = result.stdout + result.stderr
        if (result.code === 0 && /Logged in using ChatGPT\b/u.test(output)) {
          fact.status = 'authenticated'; fact.authMode = 'subscription'
        } else if (result.code === 0 && /Logged in using an API key\b/u.test(output)) {
          fact.status = 'authenticated'; fact.authMode = 'api_key'
        } else if (result.code === 1 && /Not logged in\b/u.test(output)) fact.status = 'signed_out'
      } else if (key === 'opencode' && result.code === 0) {
        const store = await readOpenCodeNativeAuth(env)
        if (options.provider)
          return [settle({ ...fact, ...await opencodeProviderSeat(options.provider, object(store[options.provider]), options.model, opencode) })]
        // Inventory reports each usable provider on its own row, as model admission reads it: every stored credential,
        // every provider OpenCode's own configuration declares, and OpenCode's keyless free tier.
        const rows = await opencodeInventory(store, opencode)
        if (rows.length) return rows.map((row) => settle({ ...fact, ...row }))
        const output = (result.stdout + result.stderr).replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
        fact.authMode = /\boauth\b/iu.test(output) ? 'subscription' : /\bapi\b/iu.test(output) ? 'api_key' : 'unknown'
        fact.status = fact.authMode !== 'unknown' ? 'authenticated' : /\b0 credentials?\b/iu.test(output) ? 'signed_out' : 'unknown'
      } else if (key === 'pi') {
        const checks = options.provider ? [result] : [result, ...await Promise.all(['anthropic', 'github-copilot', 'google-gemini-cli'].map((provider) =>
          probe(bin, ['auth', 'check', '--provider', provider, '--json', '--no-refresh'])))]
        const auth: Array<Record<string, unknown>> = checks.flatMap((check) => { try { return [{ ...decode(check.stdout), exit: check.code }] } catch { return [] } })
        const ready = auth.filter((item) => item.exit === 0 && item.status === 'ready')
        fact.authMode = ready.some((item) => item.authType === 'oauth') ? 'subscription'
          : ready.some((item) => item.authType === 'api_key' || item.authType === 'apiKey') ? 'api_key' : 'unknown'
        if (options.provider && ready.length === 1 && ready[0]!.provider === options.provider) fact.provider = options.provider
        fact.status = ready.length ? 'authenticated' : auth.length === checks.length && auth.every((item) =>
          (item.exit === 0 || item.exit === 1) && item.status === 'not_ready') ? 'signed_out' : 'unknown'
      } else if (result.code === 0 && key === 'kimi') {
        Object.assign(fact, await kimiLoginState(bin, native.env, options.model, provider, { timeoutMs: timeout, signal: options.signal, cwd: options.cwd }))
      } else if (result.code === 0 && key === 'gemini') {
        Object.assign(fact, await geminiLoginState(env.HOME?.trim() || backendHome(), env))
      }
    } catch { /* Unrecognized or unsupported native output remains unknown. */ }
    return settle(fact)
  }))
  options.signal?.throwIfAborted()
  return results.flatMap((result) => { if (result.status === 'rejected') throw result.reason; return result.value })
}

/**
 * One OpenCode provider's stored credential. A plan key is a subscription; it is authenticated once OpenCode's own
 * catalog lists the requested model (any model when none is named) for that provider. No model turn is sent.
 */
async function opencodeProviderSeat(provider: string, auth: Record<string, unknown>, model: string | undefined,
  probe: (args: readonly string[]) => Promise<NativeStatus>, config?: Promise<OpenCodeConfig>): Promise<Omit<LocalSeat, 'harness'>> {
  const mode = auth.type === 'oauth' && typeof auth.refresh === 'string' && !!auth.refresh.trim() ? 'subscription'
    : auth.type === 'api' && typeof auth.key === 'string' && !!auth.key.trim() ? 'api_key' : 'unknown'
  const seat: Omit<LocalSeat, 'harness'> = { provider: mode === 'unknown' ? null : provider, status: mode === 'unknown' ? 'unknown' : 'configured',
    authMode: mode, source: 'native_store', fix: 'opencode auth list --pure' }
  if (mode === 'api_key' && PLAN_KEYED_PROVIDERS.has(provider)) {
    Object.assign(seat, { authMode: 'subscription', credential: 'plan_key' })
    // `--pure`: the turn's config loads Bridge plugins, whose cold start outlasts the probe timeout.
    const verifyEndpoint = provider === OPENCODE_ZAI_PLAN_PROVIDER && model !== undefined
    const listed = await probe(['models', provider, '--pure', ...(verifyEndpoint ? ['--verbose'] : [])])
    const ids = listed.stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').split('\n').map((line) => line.trim())
    const admitted = verifyEndpoint
      ? isNativeOpenCodeZaiPlanModel(readOpenCodeCatalogModel(listed.stdout, provider, model), model)
      : ids.some((id) => model ? id === `${provider}/${model}` : id.startsWith(`${provider}/`))
    if (listed.code === 0 && admitted)
      Object.assign(seat, { status: 'authenticated', source: 'native_catalog', fix: `opencode models ${provider} --pure` })
  }
  // A provider declared in OpenCode's own configuration (a custom endpoint and its key) bills that endpoint. Its catalog
  // rows carry no price, which reads as zero, so it is configured and never free.
  if (mode === 'unknown' && provider !== 'opencode') {
    const declared = await (config ?? readOpenCodeConfig(probe))
    const entry = declared.providers.get(provider)
    if (entry) return declaredSeat(provider, entry, declared.model)
  }
  // With no stored credential, OpenCode can still serve a model its own catalog prices at zero
  // (`opencode/*-free` needs no login). Z.ai Coding Plan still requires an enrolled plan key.
  if (mode === 'unknown' && model && provider !== OPENCODE_ZAI_PLAN_PROVIDER) {
    const listed = await probe(OPENCODE_CATALOG_READ)
    const row = listed.code === 0 ? readOpenCodeCatalogModel(listed.stdout, provider, model) : undefined
    if (provider === 'opencode' ? isNativeOpenCodeFreeModel(row, model) : openCodeCatalogModelIsFree(row)) {
      const start = provider === 'opencode' ? await openCodeFreeStartModel(probe, config ?? readOpenCodeConfig(probe)) : undefined
      Object.assign(seat, { provider, status: 'authenticated', authMode: 'free', source: 'native_catalog',
        fix: `opencode models ${provider} --verbose --pure`, ...(start ? { defaultModel: start } : {}) })
    }
  }
  return seat
}

/**
 * OpenCode names no default model when nothing is configured. With only its own free tier usable, OpenCode 1.19.6
 * starts a turn on big-pickle (`opencode run` from an empty HOME logs `build · big-pickle`; Tangle Sandbox,
 * 2026-12-14). Any configured model, stored credential, declared provider or provider key OpenCode finds in the
 * environment lists other models, and then this names none.
 */
const OPENCODE_FREE_START_MODEL = 'opencode/big-pickle'
async function openCodeFreeStartModel(probe: OpenCodeProbe, config: Promise<OpenCodeConfig>): Promise<string | undefined> {
  if ((await config).model) return undefined
  const listed = await probe(OPENCODE_CATALOG_READ)
  const ids = listed.code === 0 ? openCodeCatalogIds(listed.stdout) : []
  return ids.includes(OPENCODE_FREE_START_MODEL) && ids.every((id) => id.startsWith('opencode/')) ? OPENCODE_FREE_START_MODEL : undefined
}

/**
 * OpenCode's read-only answers (credential list, catalog, resolved configuration), shared for ten seconds between reads
 * with the same binary, arguments, directory and environment, and joined while one runs. `/v1/models` describes each
 * OpenCode route with the same reads, one route at a time: unshared, a Sandbox's 13 routes took 33.7 s, past a first-run
 * client's 10 s discovery bound. A read that timed out, was aborted or did not start is not kept.
 */
const openCodeReads = new Map<string, { at: number; result: Promise<NativeStatus> }>()
const OPENCODE_READ_SHARE_MS = 10_000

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
    const result = probeNativeStatus(bin, args, { timeoutMs: options.timeoutMs, signal: options.signal, cwd: options.cwd, env, maxOutputBytes: OPENCODE_READ_MAX_BYTES })
    const entry = { at: now, result }
    openCodeReads.set(key, entry)
    void result.then((read) => {
      if (typeof read.code !== 'number' && openCodeReads.get(key) === entry) openCodeReads.delete(key)
      else entry.at = Date.now()
    }, () => { if (openCodeReads.get(key) === entry) openCodeReads.delete(key) })
    return result
  }
}

type OpenCodeProbe = (args: readonly string[]) => Promise<NativeStatus>
type SeatRow = Omit<LocalSeat, 'harness'>

/** The providers OpenCode's own resolved configuration declares, and its configured default model. */
export interface OpenCodeConfig {
  model?: string
  /** `key`: the provider's resolved options carry a non-empty `apiKey`. The key itself never leaves `readOpenCodeConfig`. */
  providers: Map<string, { key: boolean }>
}

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')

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

function declaredSeat(provider: string, entry: { key: boolean }, model: string | undefined): SeatRow {
  return { provider, status: 'configured', authMode: entry.key ? 'api_key' : 'unknown', source: 'native_store',
    fix: 'opencode debug config', ...(model?.startsWith(`${provider}/`) ? { defaultModel: model } : {}) }
}

/** The `<provider>/<model>` ids in `opencode models [<provider>] [--verbose]` output. */
function openCodeCatalogIds(output: string, provider?: string): string[] {
  const lines = stripAnsi(output).split('\n').map((line) => line.trim())
  return lines.filter((line) => /^[A-Za-z0-9][A-Za-z0-9._-]*\/\S+$/u.test(line) && (!provider || line.startsWith(`${provider}/`)))
}

/**
 * Every OpenCode provider a turn can use without a login step: each stored credential, each provider the resolved
 * configuration declares that OpenCode's own catalog lists, and the keyless `opencode` tier when that catalog lists a
 * zero-priced model on OpenCode's public endpoint. Rows are ordered by provider id. No model turn is sent.
 */
async function opencodeInventory(store: Record<string, unknown>, probe: OpenCodeProbe): Promise<SeatRow[]> {
  const stored = Object.keys(store).filter((id) => nativeIdentifier(id) === id)
  const config = readOpenCodeConfig(probe)
  // A stored credential lists that provider's models, so OpenCode then starts elsewhere than its free tier.
  const start = stored.length ? Promise.resolve(undefined) : openCodeFreeStartModel(probe, config).catch(() => undefined)
  const [declared, free] = await Promise.all([
    config.then(({ providers, model }) => Promise.all([...providers].filter(([id]) => id !== 'opencode' && !stored.includes(id))
      .map(async ([id, entry]): Promise<[string, SeatRow] | undefined> => {
        const listed = await probe(OPENCODE_CATALOG_READ)
        return listed.code === 0 && openCodeCatalogIds(listed.stdout, id).length ? [id, declaredSeat(id, entry, model)] : undefined
      }))),
    stored.includes('opencode') ? undefined : probe(OPENCODE_CATALOG_READ).then((listed): SeatRow | undefined =>
      listed.code === 0 && openCodeCatalogIds(listed.stdout, 'opencode').some((id) =>
        isNativeOpenCodeFreeModel(readOpenCodeCatalogModel(listed.stdout, 'opencode', id.slice('opencode/'.length)), id.slice('opencode/'.length)))
        ? { provider: 'opencode', status: 'authenticated', authMode: 'free', source: 'native_catalog', fix: 'opencode models opencode --verbose --pure' }
        : undefined),
  ])
  const rows: Array<[string, SeatRow]> = [
    ...await Promise.all(stored.map(async (id): Promise<[string, SeatRow]> =>
      [id, await opencodeProviderSeat(id, object(store[id]), undefined, probe, config)])),
    ...declared.filter((row): row is [string, SeatRow] => row !== undefined),
    ...(free ? [['opencode', { ...free, ...await start.then((model) => model ? { defaultModel: model } : {}) }] as [string, SeatRow]] : []),
  ]
  const { model } = await config
  return rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) =>
    row.provider && !row.defaultModel && model?.startsWith(`${row.provider}/`) ? { ...row, defaultModel: model } : row)
}

/** Kimi Code's membership endpoint. A key here draws the plan's own quota; Moonshot platform endpoints bill per token. */
const KIMI_CODE_PLAN_ENDPOINT = 'https://api.kimi.com/coding/v1'

/**
 * Kimi Code's own local server answers whether its managed subscription login holds a token (`GET /api/v1/auth`),
 * which configured provider serves a model (`GET /api/v1/config`) and whether that provider holds a key
 * (`GET /api/v1/providers`). All read local state: no model turn, token refresh or credential leaves the server.
 * A model served by any other Kimi provider is not this subscription, unless it is a Kimi Code membership key.
 */
async function kimiLoginState(bin: string, env: NodeJS.ProcessEnv, model: string | undefined, provider: string | null,
  options: { timeoutMs: number; signal?: AbortSignal; cwd?: string }): Promise<Pick<LocalSeat, 'provider' | 'status' | 'authMode' | 'fix' | 'credential'>> {
  const stop = AbortSignal.any([AbortSignal.timeout(options.timeoutMs), ...(options.signal ? [options.signal] : [])])
  stop.throwIfAborted()
  // The server otherwise refreshes its model catalog on start, which can refresh the OAuth token and calls Kimi's API.
  const child = spawn(bin, ['web', '--json', '--host', '127.0.0.1', '--port', '0'], { cwd: options.cwd,
    env: { ...env, KIMI_CODE_MODEL_CATALOG_REFRESH_ON_START: '0', KIMI_CODE_MODEL_CATALOG_REFRESH_INTERVAL_MS: '0' },
    detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  // A timeout or caller abort stops the server at once; otherwise it gets the default grace to save its own state.
  const kill = () => killTreeSync(child, 'SIGKILL')
  stop.addEventListener('abort', kill, { once: true })
  child.once('error', kill)
  try {
    const ready = await kapReady(child)
    if (!ready) return { provider: null, status: 'unknown', authMode: 'unknown' }
    const read = async (path: string): Promise<Record<string, unknown>> => {
      const response = await fetch(`${ready.origin}/api/v1/${path}`, { headers: { authorization: `Bearer ${ready.token}` }, redirect: 'error', signal: stop })
      const reply = object(await response.json())
      if (!response.ok || reply.code !== 0) throw new Error(`kimi ${path} answered HTTP ${response.status}`)
      return object(reply.data)
    }
    // A build without the provider listing reads no plan key; its OAuth login reads as before.
    const [auth, config, providers] = await Promise.all([read('auth'), read('config'), read('providers').catch((): Record<string, unknown> => ({}))])
    const managed = object(auth.managed_provider)
    // Kimi keys a model as `kimi-code/<model>`, the id the Bridge passes as `--model`; no model means Kimi's default.
    const route = model ? `kimi-code/${model}` : nativeIdentifier(config.default_model)
    const served = route === undefined ? managed.name : object(object(config.models)[route]).provider
    // A key-only provider serves turns while the managed login reads `unauthenticated`, so the key is read first.
    const items: unknown[] = Array.isArray(providers.items) ? providers.items : []
    if (kimiPlanKey(object(items.find((item) => object(item).id === served))))
      return { provider, status: 'authenticated', authMode: 'subscription', credential: 'plan_key' }
    if (auth.managed_provider === null || ['unauthenticated', 'expired', 'revoked'].includes(managed.status as string))
      return { provider: null, status: 'signed_out', authMode: 'unknown' }
    if (managed.status !== 'authenticated') return { provider: null, status: 'unknown', authMode: 'unknown' }
    if (served === managed.name) return { provider, status: 'authenticated', authMode: 'subscription' }
    const other = typeof served === 'string' ? object(object(config.providers)[served]) : {}
    return { provider: null, status: served === undefined ? 'unknown' : 'configured',
      authMode: other.has_api_key === true ? 'api_key' : 'unknown', fix: 'kimi provider list' }
  } finally {
    stop.removeEventListener('abort', kill)
    await killTree(child)
  }
}

/**
 * A Kimi Code membership key, as Kimi's own local server lists the provider (`GET /api/v1/providers`): the `kimi` type on
 * the plan's coding endpoint, a non-empty key, and Kimi's own `connected` status. That listing reads local config only;
 * it reports `error` for a provider holding both a key and an OAuth table, which Kimi refuses to run, and no key for the
 * OAuth provider's empty one, though `/api/v1/config` reports `has_api_key` for it.
 */
function kimiPlanKey(entry: Record<string, unknown>): boolean {
  const endpoint = typeof entry.base_url === 'string' && URL.canParse(entry.base_url) ? new URL(entry.base_url) : undefined
  return entry.type === 'kimi' && entry.has_api_key === true && entry.status === 'connected'
    && !!endpoint && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
    && `${endpoint.origin}${endpoint.pathname.replace(/\/+$/u, '')}` === KIMI_CODE_PLAN_ENDPOINT
}

/** Read Gemini's selected native auth mode without retrieving a key from its keychain. */
export async function geminiLoginState(home: string, env: NodeJS.ProcessEnv): Promise<Pick<LocalSeat, 'status' | 'authMode'>> {
  const root = join(home, '.gemini')
  const settings = await state(join(root, 'settings.json'))
  const selected = object(object(settings.security).authentication).selectedType ?? settings.selectedAuthType
    ?? (env.GEMINI_API_KEY?.trim() ? 'gemini-api-key' : undefined)
  if (selected === 'gemini-api-key') return { status: env.GEMINI_API_KEY?.trim() ? 'configured' : 'unknown', authMode: 'api_key' }
  if (selected !== undefined && selected !== 'oauth-personal') return { status: 'unknown', authMode: 'unknown' }
  const auth = await state(join(root, 'oauth_creds.json'))
  const stored = typeof auth.refresh_token === 'string' && !!auth.refresh_token
  return { status: stored ? 'configured' : 'signed_out', authMode: stored ? 'subscription' : 'unknown' }
}

/** Project exactly the read-only native settings selectors, then resolve their effective environment once. */
async function readClaudeNativeContext(options: { cwd: string; env: NodeJS.ProcessEnv; flags: readonly string[] }) {
  const flags = options.flags.flatMap((flag, index) => flag === '--settings' || flag === '--setting-sources' ? [flag, options.flags[index + 1] ?? ''] : [])
  const root = findGitDir(options.cwd)?.repoRoot ?? options.cwd
  const index = flags.lastIndexOf('--setting-sources')
  const sources = (index < 0 ? 'user,project,local' : flags[index + 1] ?? '').split(',')
  const paths = [sources.includes('user') ? join(options.env.CLAUDE_CONFIG_DIR || join(options.env.HOME || backendHome(), '.claude'), 'settings.json') : null,
    sources.includes('project') ? join(root, '.claude/settings.json') : null, sources.includes('local') ? join(root, '.claude/settings.local.json') : null,
    ...flags.flatMap((flag, index) => flag === '--settings' && !flags[index + 1]!.trimStart().startsWith('{') ? [resolve(options.cwd, flags[index + 1]!)] : [])]
  const settings = await Promise.all(paths.filter((path): path is string => path !== null).map(state))
  for (let index = 0; index < flags.length; index++) if (flags[index] === '--settings' && flags[index + 1]!.trimStart().startsWith('{')) settings.push(object(JSON.parse(flags[index + 1]!)))
  if (settings.some((item) => Object.entries(object(item.env)).some(([key, value]) => key.includes('\0') || typeof value !== 'string' || value.includes('\0')))) throw new Error('Native settings environment contains an invalid entry')
  return { settings, flags, env: Object.assign({}, options.env, ...settings.map((item) => object(item.env))) as NodeJS.ProcessEnv }
}
