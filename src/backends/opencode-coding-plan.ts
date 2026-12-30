import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { configuredJailBackend } from '../config.js'
import { selectJailBackend } from '../jail/index.js'
import { OFFLINE_SHELL, resolveJailRoot } from '../jail/types.js'
import { nativeJson, nativeObject } from '../lib/native-state.js'
import { openCodeDataHome, OPENCODE_NATIVE_AUTH_STORE, readOpenCodeNativeAuth } from '../lib/opencode-native-auth.js'
import { OPENCODE_ZAI_PLAN_ENDPOINT, OPENCODE_ZAI_PLAN_PROVIDER } from '../opencode-native-catalog.mjs'
import { exceedsHostEnvValueLimit } from '../executors/host.js'
import { DEFAULT_PI_INFERENCE_MAX_REQUEST_BYTES, startScopedInferenceProxy } from './pi-inference-transport.js'
import { BackendError, type ChatRequest } from './types.js'

const PLAN_PREFIX = `${OPENCODE_ZAI_PLAN_PROVIDER}/`
// Keep the plan's shared wait within the same limit as a single native retry.
const configuredWait = Number(process.env.OPENCODE_RETRY_WAIT_MAX_MS)
export const RETRY_WAIT_LIMIT_MS = Number.isFinite(configuredWait) ? Math.max(1_000, configuredWait) : 60_000
const PLAN_ENV = ['HOME', 'PATH', 'SHELL', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'LC_ALL',
  'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'] as const

function planned(req: ChatRequest, model: string | null): model is string {
  return !!req.subscriptionAdmission && !!model?.startsWith(PLAN_PREFIX)
}

/** Forward native settings and toolchain paths, without operator provider variables or config overrides. */
export function opencodePlanParentEnv(req: ChatRequest, model: string | null, host = process.env): NodeJS.ProcessEnv {
  return planned(req, model)
    ? Object.fromEntries(PLAN_ENV.map((key) => [key, host[key]]))
    : host
}

function refuse(message: string): never {
  throw new BackendError(message, 'subscription_required', undefined, { providerDispatch: 'not_started' })
}

/** The admitted provider key stays with the existing fixed-model inference proxy on the Bridge host. */
export async function openCodeCodingPlanLaunch(req: ChatRequest, model: string | null, env: NodeJS.ProcessEnv) {
  if (!planned(req, model)) return undefined
  const spec = req.jailSpec
  const jail = selectJailBackend(process.platform, spec?.backend ?? configuredJailBackend())
  if (!spec?.readConfine || process.platform !== 'linux' || !jail.networkCapability ||
      (jail.networkCapability === 'tcp-port' && !spec.hostEgressEnforced))
    return refuse('OpenCode Coding Plan needs an enforced Linux filesystem and network jail.')

  const root = resolveJailRoot(spec.root, spec.projectDir)
  const authPath = join(root, '.local/share', OPENCODE_NATIVE_AUTH_STORE)
  const priorAuth = await lstat(authPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (priorAuth) return refuse('OpenCode Coding Plan needs a jail home without a preexisting native credential store.')
  // The child may use a private XDG directory for its retained session. Only
  // the Bridge host's native login can fund this proxy.
  const credential = await readOpenCodeNativeAuth()
    .then((store) => nativeObject(store[OPENCODE_ZAI_PLAN_PROVIDER]))
    .catch(() => refuse('The enrolled OpenCode Coding Plan credential could not be read.'))
  if (credential.type !== 'api' || typeof credential.key !== 'string' || !credential.key.trim())
    return refuse('The enrolled OpenCode Coding Plan credential is missing.')

  const proxy = await startScopedInferenceProxy({ model: model.slice(PLAN_PREFIX.length),
    apiMode: 'openai-completions', upstreamBaseUrl: OPENCODE_ZAI_PLAN_ENDPOINT, upstreamApiKey: credential.key,
    pressure: { root: join(openCodeDataHome(), 'cli-bridge', 'pressure'), maxWaitMs: RETRY_WAIT_LIMIT_MS },
    maxRequestBytes: DEFAULT_PI_INFERENCE_MAX_REQUEST_BYTES })
  try {
    const config = nativeJson(env.OPENCODE_CONFIG_CONTENT ?? '{}')
    if (spec.offlineTools?.isolateShell && jail.networkCapability === 'namespace') config.shell = OFFLINE_SHELL
    const provider = nativeObject(config.provider)
    const pinned = nativeObject(provider[OPENCODE_ZAI_PLAN_PROVIDER])
    config.provider = { [OPENCODE_ZAI_PLAN_PROVIDER]: { ...pinned,
      options: { baseURL: proxy.localBaseUrl, apiKey: proxy.scopedApiKey } } }
    const content = JSON.stringify(config)
    if (exceedsHostEnvValueLimit(content)) return refuse('The scoped OpenCode Coding Plan launch exceeds the native configuration limit.')
    const endpointHost = new URL(OPENCODE_ZAI_PLAN_ENDPOINT).hostname
    const providerHost = (host: string) => host.trim().toLowerCase().replace(/:443$/u, '') === endpointHost
    if (spec.proxySecrets?.some((binding) => binding.hosts.some(providerHost)))
      return refuse('OpenCode Coding Plan cannot share its provider host with a profile proxy secret.')
    return {
      env: { ...env, OPENCODE_CONFIG_CONTENT: content, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' },
      jail: { ...spec, requireEnforcement: true,
        authSources: spec.authSources?.filter((source) => source.jailRel !== '.local/share/opencode' && source.jailRel !== '.config/opencode'),
        vendorHosts: spec.vendorHosts?.filter((host) => !providerHost(host)),
        passThroughHosts: spec.passThroughHosts?.filter((host) => !providerHost(host)),
        hostLoopbackPorts: [...(spec.hostLoopbackPorts ?? []), Number(new URL(proxy.localBaseUrl).port)] },
      scopedApiKey: proxy.scopedApiKey, close: proxy.close,
    }
  } catch (error) {
    await proxy.close()
    throw error
  }
}
