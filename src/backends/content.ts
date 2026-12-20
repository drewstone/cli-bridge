import type { InputPart } from '@tangle-network/agent-interface'
import type { HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts/contract'
import { encodeInput, type EncodedInput } from '@tangle-network/sdk-cli-runner/wire/content'
import type { ChatDelta, ChatMessage, ChatMessageContent, ChatContentPart } from './types.js'

/** What a route that sends only text accepts: every attachment stays a marker in the text. */
export const TEXT_ONLY: HarnessRow['content'] = { image: 'none', file: 'none', mediaTypes: [] }

/**
 * One chat content part as the shared `InputPart`. An image whose bytes ride inline becomes a `data:` URL, the
 * form the shared encoder carries as base64, and is labelled by its media type so its marker never prints the bytes.
 */
function toInputPart(part: ChatContentPart): InputPart {
  if (part.type === 'text') return { type: 'text', text: part.text }
  if (part.type === 'file') {
    const { filename, mediaType, url, path, content } = part
    return { type: 'file', ...defined({ filename, mediaType, url, path, content }) }
  }
  // A tool result can hold parts of other shapes (an MCP image carries `data`); those keep a bare marker.
  const linked = part.type === 'image' ? undefined : (part as { image_url?: string | { url?: string } }).image_url
  const value = part.type === 'image' ? part.image ?? part.url : typeof linked === 'string' ? linked : linked?.url
  const declared = part.type === 'image' ? part.mediaType ?? part.mimeType : undefined
  // A value is a URL, bare base64 bytes, or neither (a name such as `photo.png`). Only bytes become a `data:`
  // URL; a name is never sent to a wire as image data, it stays the marker's label. No image encodes to 64
  // base64 characters or fewer, so a shorter value is a name.
  const linkedUrl = value !== undefined && /^[a-z][a-z0-9+.-]*:/i.test(value)
  const bytes = value !== undefined && !linkedUrl && value.length > 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)
  const url = linkedUrl ? value : bytes ? `data:${declared ?? 'image/jpeg'};base64,${value}` : undefined
  const named = value !== undefined && !linkedUrl && !bytes ? value : undefined
  const mediaType = declared ?? (url === undefined ? undefined : /^data:([^;,]+)/i.exec(url)?.[1])
  const { filename, path } = part.type === 'image' ? part : { filename: undefined, path: undefined }
  const label = filename ?? named ?? (path === undefined && url?.startsWith('data:') ? mediaType ?? 'image' : undefined)
  return { type: 'image', ...defined({ filename: label, mediaType, url, path }) }
}

function defined<T extends Record<string, string | undefined>>(fields: T): { [K in keyof T]?: string } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: string }
}

export function toInputParts(content: ChatMessageContent): InputPart[] {
  if (content === null) return []
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return content.map(toInputPart)
}

/**
 * The messages of one turn, encoded for a route that accepts `accepts` (a registry row's `content`). One message
 * is its own parts; several are each led by their `[role]`. Every attachment the route cannot carry stays in the
 * text as its marker and is listed in `withheld`.
 */
export function encodeMessages(messages: readonly ChatMessage[], accepts: HarnessRow['content']): EncodedInput {
  if (messages.length === 1) return encodeInput(toInputParts(messages[0]!.content), accepts)
  return encodeInput(messages.flatMap((message) => {
    const parts = toInputParts(message.content)
    const first = parts.findIndex((part) => part.type === 'text')
    if (first < 0) return [{ type: 'text' as const, text: `[${message.role}]` }, ...parts]
    return parts.map((part, index) => index === first && part.type === 'text' ? { ...part, text: `[${message.role}] ${part.text}` } : part)
  }), accepts)
}

export function flattenMessages(messages: readonly ChatMessage[], options: { includeSystem?: boolean } = {}): string {
  const includeSystem = options.includeSystem ?? true
  return encodeMessages(includeSystem ? messages : messages.filter((m) => m.role !== 'system'), TEXT_ONLY).text
}

/** One message's content as the text a model reads, every attachment a marker. */
export function contentToText(content: ChatMessageContent): string {
  return encodeInput(toInputParts(content), TEXT_ONLY).text
}

/**
 * Rough token estimate (~4 chars/token) for backends whose CLI emits no usage
 * (kimi-code, opencode). A floor, not exact: the input estimate sees only the
 * request messages, not the backend's injected system prompt or tool schemas.
 * Callers flag the resulting usage `estimated` so cost ledgers price it as
 * approximate, never as measured provider truth.
 */
export function tokensFromChars(chars: number): number {
  return Math.max(0, Math.ceil(chars / 4))
}

/**
 * Total characters the model actually reads for a request — message content PLUS
 * assistant tool-call structures (id + name + arguments), which `flattenMessages`
 * deliberately omits. Used only for usage estimation, where dropping tool calls
 * would systematically undercount tool-heavy turns and make them look cheaper than
 * they were. Counts the semantic payload, not JSON framing.
 */
export function estimateMessagesChars(messages: ChatMessage[]): number {
  let n = 0
  for (const m of messages) {
    n += contentToText(m.content).length
    for (const tc of m.tool_calls ?? []) {
      n += (tc.id?.length ?? 0) + (tc.function?.name?.length ?? 0) + (tc.function?.arguments?.length ?? 0)
    }
  }
  return n
}

/**
 * A tool call the harness ran itself, as `delta.tool_results` reports it; `content` is what the model got back.
 * A text result is kept verbatim; a list of parts is rendered as the model reads it.
 */
export function toolResult(id: string, name: string, isError: boolean, content: unknown): NonNullable<ChatDelta['tool_results']>[number] {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? contentToText(content as ChatContentPart[]) : undefined
  return isError ? { id, name, status: 'error', ...(text ? { error: text } : {}) } : { id, name, status: 'completed', ...(text === undefined ? {} : { output: text }) }
}

/** The inline images of `messages` as the shared encoder carries them to a wire that takes base64. */
export function extractImageAttachments(messages: readonly ChatMessage[]): { data: Buffer; mediaType: string }[] {
  return messages.flatMap((message) => encodeInput(toInputParts(message.content), { image: 'base64', file: 'none', mediaTypes: [] }).blocks)
    .flatMap((block) => block.type === 'image' ? [{ data: Buffer.from(block.data, 'base64'), mediaType: block.mediaType }] : [])
}
