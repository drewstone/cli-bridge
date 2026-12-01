const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined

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
  return !!cost && Object.keys(cost).every((key) => ['input', 'output', 'cache'].includes(key)) &&
    (cost.cache === undefined || !!cache && Object.keys(cache).every((key) => ['read', 'write'].includes(key))) &&
    [cost.input, cost.output, cache?.read ?? 0, cache?.write ?? 0].every((value) => value === 0)
}
