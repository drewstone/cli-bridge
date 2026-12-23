/**
 * OpenCode's curated route seed. It is the never-empty FALLBACK `src/routes/models.ts` serves when live discovery
 * fails, and it defines the provider prefixes the Bridge routes for OpenCode. OpenCode adds its own `opencode` tier
 * (OpenCode lists only the free models without a key) and each provider its resolved configuration declares, such as
 * a Tangle Sandbox's Router endpoint; other providers OpenCode detects from the environment stay out. A stored
 * credential for one of those other providers has no route, so `src/local-seats.ts` does not read it as a usable seat.
 */
import type { ModelSpec } from './lib/model-discovery.js'

export const OPENCODE_MODELS: ReadonlyArray<ModelSpec> = [
  { id: 'kimi-for-coding/k3', note: 'Kimi K3 via the Kimi Code subscription' },
  { id: 'zai-coding-plan/glm-5.3', note: 'GLM 5.3 via the Z.ai coding plan' },
  { id: 'zai-coding-plan/glm-5-turbo', note: 'GLM 5 Turbo via the Z.ai coding plan' },
  { id: 'deepseek/deepseek-v4-pro' },
  { id: 'deepseek/deepseek-flash', note: 'DeepSeek V4.1 Flash; deepseek-v4-flash is a retired alias' },
  // The router seed makes tangle-router a routable opencode provider, so a host
  // whose direct provider account is unfunded can still reach the same model.
  { id: 'tangle-router/deepseek/deepseek-v4.1-flash', note: 'DeepSeek V4.1 Flash via opencode → tangle-router (TANGLE_API_KEY required)' },
]

/** Routable provider prefixes = the distinct providers named in the seed. */
export const OPENCODE_PROVIDERS: readonly string[] = [...new Set(OPENCODE_MODELS.map((model) => model.id.split('/')[0]!))]
