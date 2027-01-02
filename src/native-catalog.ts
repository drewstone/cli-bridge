import { parseSeatSpec } from '@tangle-network/agent-interface'
import { BackendError, type ChatRequest, type NativeSubscriptionInvocation } from './backends/types.js'
import { localHarnesses, type Config } from './config.js'
import { detectLocalSeats, type LocalSeat } from './local-seats.js'
import type { ModelEntry } from './model-entry.js'
import { CLAUDE_SETTING_SOURCE_FLAGS } from './backends/claude.js'
import {
  assertOpenCodePublicFreeModel, hasNativeOpenCodeScopedConfig, OPENCODE_PUBLIC_CHAT_ENDPOINT, OPENCODE_ZAI_PLAN_ENDPOINT, OPENCODE_ZAI_PLAN_PROVIDER,
} from './opencode-native-catalog.mjs'
import { probeNativeStatus } from './lib/native-status.js'
import { openCodeDataHome } from './lib/opencode-native-auth.js'

export type CatalogRow = Omit<ModelEntry, 'authentication'>
export type NativeModelFacts = Omit<LocalSeat, 'harness'> & { failure?: string; listedModels?: readonly string[] }
export type CodexCatalogReader = (options: { model: string; cwd: string; env: NodeJS.ProcessEnv; flags: readonly string[]; signal?: AbortSignal; listModels?: boolean }) => Promise<NativeModelFacts>
/**
 * How long a turn waits for one read of the runner's own login. A read that runs out of time reads as no subscription, so a
 * turn on a busy host was refused with 403 after 10 s (release check, load 80, 2026-12-25). Listings keep the shorter limit.
 */
const ADMIT_READ_MS = 30_000
const probeTimeout = (error: unknown): error is BackendError => error instanceof BackendError && error.code === 'timeout' && error.providerDispatch === 'not_started'
const unknown = (fix?: string): NativeModelFacts => ({ provider: null, status: 'unknown', authMode: 'unknown', source: 'native_status', ...(fix ? { fix } : {}) })
/** `Name: message` for a probe failure and its causes; probe errors carry no native output. */
const failureText = (error: unknown, depth = 0): string => error instanceof Error ? `${error.name}: ${error.message}${error.cause !== undefined && depth < 3 ? ` <- ${failureText(error.cause, depth + 1)}` : ''}` : String(error)

/** Native configuration/auth facts stay on the Bridge host. Each context is fresh for admission. */
export function createNativeCatalog(config: Config, codex?: CodexCatalogReader, cwd = process.cwd()) {
  const context = (purpose: 'admit' | 'describe', cwd: string, signal?: AbortSignal, sourceEnv: NodeJS.ProcessEnv = process.env, flags?: readonly string[]) => {
    const cache = new Map<string, Promise<NativeModelFacts>>()
    return (row: CatalogRow): Promise<NativeModelFacts> => {
      // OpenCode and Kimi facts depend on the model too: a credential-free provider serves only its zero-cost models,
      // a plan key only the models its plan lists, and Kimi's subscription only the models its managed provider serves.
      const key = `${row.backend}:${row.provider ?? ''}:${['codex', 'pi', 'opencode', 'kimi-code'].includes(row.backend) ? row.id : ''}`
      const pending = cache.get(key)
      if (pending) return pending
      const descriptor = localHarnesses.find(([, harness]) => harness === row.backend)
      const facts = (async (): Promise<NativeModelFacts> => {
        if (!descriptor) return { ...unknown(), provider: row.provider }
        if (descriptor[0] === 'codex') {
          if (!codex) return unknown('codex login status')
          const probe = () => codex({ model: row.id, cwd, env: sourceEnv, flags: flags ?? [], signal, listModels: purpose === 'describe' })
          try { return await probe() } catch (error) {
            signal?.throwIfAborted()
            // The reader has awaited shutdown. Only this read-only admission can be repeated.
            if (purpose !== 'admit' || !probeTimeout(error)) throw error
            return probe()
          }
        }
        return (await detectLocalSeats({ config, harnesses: [descriptor[1]], provider: row.provider ?? undefined, model: nativeModel(row.id), env: sourceEnv, flags: flags ?? (row.backend === 'claude-code' ? CLAUDE_SETTING_SOURCE_FLAGS : []), cwd, signal,
          ...(purpose === 'admit' ? { timeoutMs: ADMIT_READ_MS } : {}) }))[0]!
      })().catch((error: unknown) => {
        signal?.throwIfAborted()
        if (purpose === 'admit' && row.backend === 'codex' && probeTimeout(error)) throw error
        return { ...unknown(descriptor?.[2]), failure: failureText(error) }
      })
      cache.set(key, facts)
      return facts
    }
  }
  return {
    async admit(request: ChatRequest, backend: string, signal: AbortSignal): Promise<void> {
      if (!config.subscriptionsOnly) return
      let requestedProvider: string | null = null
      try { requestedProvider = parseSeatSpec(request.model).provider } catch { /* Unresolved native routes cannot assert a provider. */ }
      const descriptor = localHarnesses.find(([, harness]) => harness === backend), generic = unknown('tangle graph run --help')
      const refuse = (facts: NativeModelFacts, detail?: string): never => {
        const cause = !facts.provider ? 'provider_unresolved' : facts.authMode === 'api_key' ? 'api_key_selected'
          : facts.status === 'signed_out' || facts.status === 'missing' ? 'not_authenticated' : 'subscription_unverified'
        const fix = facts.fix ?? (facts.authMode === 'api_key' && descriptor
          ? [descriptor[0], ...descriptor[3]].join(' ') : descriptor?.[2]) ?? 'tangle graph run --help'
        throw new BackendError(`${detail ?? `Subscription authentication is required for the selected ${backend} route (${cause}).`}${facts.failure ? ` Probe: ${facts.failure}.` : ''} Run: ${fix}`,
          'subscription_required', undefined, { providerDispatch: 'not_started', subscription: { cause, fix, harness: backend, provider: facts.provider && /^[A-Za-z0-9._-]{1,128}$/u.test(facts.provider) ? facts.provider : null } })
      }
      if (!descriptor || request.execution && request.execution.kind !== 'host') refuse(generic, 'Subscription admission requires a configured native backend on the actual Bridge host.')
      if (request.protectedModelCredential) refuse(generic, 'A request-scoped model credential replaces native subscription authentication; remove that caller override.')
      let checked = false
      const check = async (invocation: NativeSubscriptionInvocation): Promise<void> => {
        if (invocation.credentialOverride || invocation.model !== request.model) refuse(generic, 'The effective native model credential or route differs from the admitted subscription request.')
        const endpoint = invocation.endpoint && URL.canParse(invocation.endpoint) ? new URL(invocation.endpoint) : undefined
        if (invocation.endpoint && (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)) refuse(generic)
        if (invocation.executor !== 'host') refuse(generic, 'Subscription readiness must be checked in the actual native executor.')
        const provider = invocation.provider ?? requestedProvider ?? descriptor?.[4] ?? null
        const codingPlan = backend === 'opencode' && provider === OPENCODE_ZAI_PLAN_PROVIDER
        // Probe the host credential used by the proxy, while checking the child's effective config below.
        const probeEnv = codingPlan ? { ...invocation.env, XDG_DATA_HOME: openCodeDataHome() } : invocation.env
        const facts = await context('admit', invocation.cwd, signal, probeEnv, invocation.flags)({ id: invocation.model, backend, object: 'model', provider })
          .then((result) => { signal.throwIfAborted(); return result })
          .catch((reason: unknown) => {
            if (!signal.aborted) throw reason
            throw new BackendError(`The caller's request signal cancelled ${backend} subscription admission (${failureText(reason)}).`, 'aborted', reason, { providerDispatch: 'not_started' })
          })
        if (requestedProvider && facts.provider !== requestedProvider) {
          facts.provider = null
          if (!facts.fix && descriptor) facts.fix = [descriptor[0], ...descriptor[3]].join(' ')
        }
        // A cached native free price and the live public quote must agree before launch.
        if (!facts.provider || facts.status !== 'authenticated' || (facts.authMode !== 'subscription' && facts.authMode !== 'free')) refuse(facts)
        const keyless = facts.authMode === 'free' && facts.provider === 'opencode'
        if (codingPlan && (facts.authMode !== 'subscription' || facts.credential !== 'plan_key'))
          refuse(facts, 'The protected OpenCode route requires a native Coding Plan key enrolled on the Bridge host.')
        if (keyless || codingPlan) {
          const model = nativeModel(invocation.model), protectedProvider = keyless ? 'opencode' : OPENCODE_ZAI_PLAN_PROVIDER
          const allowedEndpoint = keyless ? OPENCODE_PUBLIC_CHAT_ENDPOINT : OPENCODE_ZAI_PLAN_ENDPOINT
          if (!model || invocation.env.OPENCODE_API_KEY || invocation.env.OPENCODE_AUTH_CONTENT ||
              invocation.env.OPENCODE_MODEL_API_KEY || (codingPlan && invocation.env.ZAI_API_KEY) ||
              (endpoint && endpoint.href !== allowedEndpoint))
            return refuse(facts, 'The protected OpenCode route must use its native credential and exact endpoint.')
          if (!hasNativeOpenCodeScopedConfig(invocation.env.OPENCODE_CONFIG_CONTENT, protectedProvider, model))
            return refuse(facts, 'OpenCode must pin both primary and auxiliary work to the exact admitted model.')
          const effective = await probeNativeStatus(config.opencodeBin, ['debug', 'config', '--pure'], {
            cwd: invocation.cwd, env: { ...invocation.env, OPENCODE_DB: ':memory:' }, timeoutMs: ADMIT_READ_MS, signal,
          })
          if (signal.aborted)
            throw new BackendError('The caller cancelled OpenCode route admission.', 'aborted', signal.reason, { providerDispatch: 'not_started' })
          if (effective.code !== 0 || !hasNativeOpenCodeScopedConfig(effective.stdout, protectedProvider, model))
            return refuse(facts, 'OpenCode resolved a different native provider or auxiliary model.')
          if (keyless) {
            try { await assertOpenCodePublicFreeModel(model, signal) } catch (error) {
              if (signal.aborted)
                throw new BackendError('The caller cancelled free OpenCode admission.', 'aborted', error, { providerDispatch: 'not_started' })
              refuse(facts, `OpenCode did not confirm the current zero rate for ${model}.`)
            }
          }
        }
        checked = true
      }
      request.subscriptionAdmission = { check, require() {
        if (!checked) refuse(generic, 'This native transport did not establish subscription admission.')
      } }
    },
    async describe(rows: readonly CatalogRow[], signal?: AbortSignal): Promise<ModelEntry[]> {
      signal?.throwIfAborted()
      const read = context('describe', cwd, signal)
      const output: ModelEntry[] = []
      for (const row of rows) {
        const facts = await read(row)
        signal?.throwIfAborted()
        const authentication = { status: facts.status, authMode: facts.authMode, ...(facts.credential ? { credential: facts.credential } : {}),
          source: facts.source, ...(facts.fix ? { fix: facts.fix } : {}) }
        const id = `${row.backend}/${facts.defaultModel}`
        output.push({ ...row, provider: facts.provider, authentication, ...(facts.defaultModel && row.id === id ? { default: true } : {}),
          ...(row.backend === 'claude-code' && row.id === 'claude-code/opus' && !facts.defaultModel ? { recommended: true } : {}) })
        if (facts.defaultModel && ![...rows, ...output].some((entry) => entry.id === id))
          output.push({ id, backend: row.backend, object: 'model', provider: facts.provider, authentication, default: true })
        if (row.id === 'codex/default' && facts.authMode === 'subscription' && facts.status === 'authenticated') {
          for (const model of facts.listedModels ?? []) {
            if (model !== facts.defaultModel)
              output.push({ id: `codex/${model}`, backend: row.backend, object: 'model', provider: facts.provider, authentication })
          }
        }
      }
      return output
    },
  }
}

function nativeModel(id: string): string | undefined {
  try { const seat = parseSeatSpec(id); return seat.provider && seat.model.startsWith(`${seat.provider}/`) ? seat.model.slice(seat.provider.length + 1) : seat.model } catch { return undefined }
}
