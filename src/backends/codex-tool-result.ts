import { isDeepStrictEqual } from 'node:util'
import { isCredentialBearingProfileConfigName } from '@tangle-network/agent-interface/profile-schema'
import { redactCredentials } from '../runtime/redact-credentials.js'

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function jsonOrText(text: string): unknown {
  if (/^\s*[\[{]/u.test(text)) {
    try { return JSON.parse(text) } catch { /* plain text */ }
  }
  return text
}

// The process reader already removes bound secrets. Do not promote private MCP
// metadata, attachment bodies or credential-shaped fields into the transcript.
function publicPayload(value: unknown): string {
  if (typeof value === 'string') return redactCredentials(value)
  return JSON.stringify(value, (key, field: unknown) => {
    if (/^(?:_meta|headers|blob|base64|bytes|attachments?|imageData|binaryData)$/iu.test(key)) return undefined
    if (isCredentialBearingProfileConfigName(key.replace(/([a-z0-9])([A-Z])/gu, '$1_$2'))) return '<redacted>'
    return typeof field === 'string' ? redactCredentials(field) : field
  })
}

export function codexMcpArguments(args: unknown): string {
  return publicPayload(typeof args === 'string' ? jsonOrText(args) : args ?? {})
}

function mcpOutput(item: Record<string, unknown>): string | undefined {
  const error = record(item.error)?.message
  if (typeof error === 'string') return publicPayload(jsonOrText(error))
  const result = record(item.result)
  if (!result) return
  const texts = Array.isArray(result.content) ? result.content.flatMap((part: unknown) => {
    const block = record(part)
    return block?.type === 'text' && typeof block.text === 'string' ? [jsonOrText(block.text)] : []
  }) : []
  const structured = result.structured_content ?? result.structuredContent
  if (texts.length === 0) return structured == null ? undefined : publicPayload(structured)
  // An MCP server often sends the same value twice, as JSON text and typed data.
  const content = texts.length === 1 ? texts[0] : texts
  return publicPayload(structured == null || isDeepStrictEqual(content, structured)
    ? content : { content, structuredContent: structured })
}

export function codexFileChanges(changes: unknown) {
  return Array.isArray(changes) ? changes.flatMap((entry: unknown) => {
    const change = record(entry)
    return change && typeof change.path === 'string' && typeof change.kind === 'string'
      ? [{ path: change.path, kind: change.kind }] : []
  }) : []
}

export function codexToolOutput(item: Record<string, unknown>): unknown {
  switch (item.type) {
    case 'mcp_tool_call': {
      const fallback = item.aggregated_output ?? item.text ?? item.content
      return mcpOutput(item) ?? (typeof fallback === 'string' ? publicPayload(jsonOrText(fallback)) : undefined)
    }
    case 'file_change': {
      const changes = codexFileChanges(item.changes)
      return changes.length ? publicPayload({ changes }) : item.aggregated_output
    }
    case 'web_search': return Array.isArray(item.results) ? publicPayload(item.results) : item.aggregated_output
    default: return item.aggregated_output ?? item.text ?? item.content
  }
}
