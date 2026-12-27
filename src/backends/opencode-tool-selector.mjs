// OpenCode's "*" and "?" selector language, restricted here to tool identifiers.
export function matchesOpenCodeTool(selector, tool) {
  let pattern = selector.replaceAll('\\', '/')
  if (pattern.endsWith(' *')) pattern = pattern.slice(0, -2)
  if (process.platform === 'win32') {
    pattern = pattern.toLowerCase()
    tool = tool.toLowerCase()
  }
  let pos = 0, offset = 0, star = -1, retry = 0
  while (offset < tool.length) {
    if (pattern[pos] === tool[offset] || pattern[pos] === '?') {
      pos++
      offset++
    } else if (pattern[pos] === '*') {
      star = pos++
      retry = offset
    } else if (star >= 0) {
      pos = star + 1
      offset = ++retry
    } else return false
  }
  return /^\**$/u.test(pattern.slice(pos))
}
