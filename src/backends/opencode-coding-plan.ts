import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { configuredJailBackend } from '../config.js'
import { backendHome } from '../jail/auth-preserve.js'
import { selectJailBackend } from '../jail/index.js'
import { resolveJailRoot } from '../jail/types.js'
import { nativeJson, nativeObject, readNativeState } from '../lib/native-state.js'
import { OPENCODE_ZAI_PLAN_ENDPOINT, OPENCODE_ZAI_PLAN_PROVIDER } from '../opencode-native-catalog.mjs'
import { exceedsHostEnvValueLimit } from '../executors/host.js'
import { DEFAULT_PI_INFERENCE_MAX_REQUEST_BYTES, startScopedInferenceProxy } from './pi-inference-transport.js'
import { BackendError, type ChatRequest } from './types.js'

const PLAN_PREFIX = `${OPENCODE_ZAI_PLAN_PROVIDER}/`
const NATIVE_AUTH_STORE = 'opencode/auth.json'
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
  const authPath = join(root, '.local/share', NATIVE_AUTH_STORE)
  const priorAuth = await lstat(authPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (priorAuth) return refuse('OpenCode Coding Plan needs a jail home without a preexisting native credential store.')
  // The child may use a private XDG directory for its retained session. Only
  // the Bridge host's native login can fund this proxy.
  const operator = opencodePlanParentEnv(req, model)
  const dataHome = operator.XDG_DATA_HOME || join(operator.HOME?.trim() || backendHome(), '.local/share')
  const credential = await readNativeState(join(dataHome, NATIVE_AUTH_STORE))
    .then((store) => nativeObject(store[OPENCODE_ZAI_PLAN_PROVIDER]))
    .catch(() => refuse('The enrolled OpenCode Coding Plan credential could not be read.'))
  if (credential.type !== 'api' || typeof credential.key !== 'string' || !credential.key.trim())
    return refuse('The enrolled OpenCode Coding Plan credential is missing.')

  const proxy = await startScopedInferenceProxy({ model: model.slice(PLAN_PREFIX.length),
    apiMode: 'openai-completions', upstreamBaseUrl: OPENCODE_ZAI_PLAN_ENDPOINT, upstreamApiKey: credential.key,
    maxRequestBytes: DEFAULT_PI_INFERENCE_MAX_REQUEST_BYTES })
  try {
    const config = nativeJson(env.OPENCODE_CONFIG_CONTENT ?? '{}')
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
      close: proxy.close,
    }
  } catch (error) {
    await proxy.close()
    throw error
  }
}
