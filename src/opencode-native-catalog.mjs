import { isDeepStrictEqual } from 'node:util'

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const fields = (value, names) => !!value && Object.keys(value).every((key) => names.includes(key))
const exactModelId = /^[a-z0-9][a-z0-9._-]{0,127}$/u
export const OPENCODE_PUBLIC_CHAT_ENDPOINT = 'https://opencode.ai/inference/openai/v1'

/** Keep OpenCode's automatic summary model and explicit selections on the admitted route. */
export function nativeOpenCodeFreeConfig(exact) {
  if (!exactModelId.test(exact)) throw new Error('OpenCode requires an exact native model id')
  const model = `opencode/${exact}`
  return {
    model,
    small_model: model,
    enabled_providers: ['opencode'],
    provider: { opencode: { whitelist: [exact] } },
    agent: { title: { disable: true } },
  }
}

export function hasNativeOpenCodeFreeConfig(config, exact) {
  let actual = object(config)
  if (typeof config === 'string') {
    try { actual = object(JSON.parse(config)) } catch { return false }
  }
  if (!actual || !exactModelId.test(exact)) return false
  const expected = nativeOpenCodeFreeConfig(exact)
  return actual.model === expected.model && actual.small_model === expected.small_model &&
    isDeepStrictEqual(actual.enabled_providers, expected.enabled_providers) &&
    isDeepStrictEqual(object(actual.provider)?.opencode, expected.provider.opencode) &&
    object(object(actual.agent)?.title)?.disable === true
}

/** Read the single exact row from `opencode models <provider> --verbose`. */
export function readOpenCodeCatalogModel(output, provider, model) {
  const lines = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').split('\n').map((line) => line.trimEnd())
  const id = `${provider}/${model}`
  const start = lines.indexOf(id), end = start < 0 ? -1 : lines.indexOf('}', start + 1)
  if (start < 0 || start !== lines.lastIndexOf(id) || lines[start + 1] !== '{' || end < 0) return
  try { return object(JSON.parse(lines.slice(start + 1, end + 1).join('\n'))) } catch { return }
}

/** A new price field or tier needs an explicit interpretation before admission. */
export function openCodeCatalogModelIsFree(row) {
  const cost = object(row?.cost), cache = object(cost?.cache)
  return fields(cost, ['input', 'output', 'cache']) &&
    (cost.cache === undefined || fields(cache, ['read', 'write'])) &&
    [cost.input, cost.output, cache?.read ?? 0, cache?.write ?? 0].every((value) => value === 0)
}

/** The effective native route must be OpenCode's own keyless chat endpoint. */
export function isNativeOpenCodeFreeModel(row, exact) {
  const api = object(row?.api)
  return row?.id === exact && row.providerID === 'opencode' && row.status === 'active' &&
    api?.id === exact && api.url === OPENCODE_PUBLIC_CHAT_ENDPOINT && api.npm === '@ai-sdk/openai-compatible' &&
    fields(object(row.headers), []) && fields(object(row.options), []) && openCodeCatalogModelIsFree(row)
}

/** A bundled zero rate alone cannot authorize a turn after its model is retired. */
export async function assertOpenCodePublicFreeModel(exact, signal) {
  if (!exactModelId.test(exact)) throw new Error('OpenCode requires an exact native model id')
  const deadline = AbortSignal.timeout(10_000)
  const response = await fetch('https://opencode.ai/inference/v1/models', {
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  })
  if (!response.ok) throw new Error('OpenCode model catalog is unavailable')
  const list = object(await response.json())?.data
  if (!Array.isArray(list)) throw new Error('OpenCode model catalog is unrecognized')
  const matching = list.filter((value) => object(value)?.id === exact)
  const row = matching.length === 1 ? matching[0] : undefined
  const cost = object(row?.cost), text = object(cost?.text)
  const input = object(text?.input), output = object(text?.output), cache = object(input?.cache)
  if (row?.owned_by !== 'opencode' || row.type !== 'chat' ||
      object(object(row.api)?.['chat-completions'])?.base_url !== OPENCODE_PUBLIC_CHAT_ENDPOINT ||
      !fields(cost, ['text']) || !fields(text, ['input', 'output']) ||
      !fields(input, ['price', 'cache']) || input.price !== 0 ||
      !fields(output, ['price']) || output.price !== 0 ||
      (input.cache !== undefined && (!fields(cache, ['read', 'write']) || !Object.values(cache).every((rate) => rate === 0)))) {
    throw new Error(`OpenCode did not confirm a zero rate for the exact native model ${exact}`)
  }
}
