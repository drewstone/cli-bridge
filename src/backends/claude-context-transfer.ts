/**
 * Native history import for Claude Code.
 *
 * Claude 2.1.334 has no session-import command. A hand-built main-chain JSONL
 * resumed with `claude --resume` and the next turn sent that earlier text
 * (scripts/claude-jsonl-resume-proof.py, Claude 2.1.334). The file lives at
 * `<config>/projects/<cwd with every non-alphanumeric turned into a dash>/<sessionId>.jsonl`.
 * A root user has `parentUuid` null and string content. The assistant's parent
 * is that user, and its content is text parts. A `last-prompt` record names
 * the leaf. Claude 2.1.346 resumes the same records (the same script with
 * CLAUDE_WANT_VERSION=2.1.346). Exact version qualification is owned by
 * tests/claude-context-transfer-real.test.ts.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ContextTransferRequestSchema,
  canonicalAgentProfileDigest,
  workspaceCwdPathForBase,
  type AgentProfile,
  type ContextTransferRequest,
} from '@tangle-network/agent-interface'
import { BackendError, type PreparedContextTransfer, type ProfileMaterializationReceipt } from './types.js'

/**
 * Claude Code versions whose hand-built JSONL resume passed
 * tests/claude-context-transfer-real.test.ts. Add a version only after that
 * test passes against it (`claude --version`, or CLAUDE_BIN).
 */
export const CLAUDE_NATIVE_IMPORT_VERSIONS: ReadonlySet<string> = new Set(['2.1.334', '2.1.346'])

export function qualifiedClaudeVersion(version: string | undefined): string | undefined {
  if (!version) return undefined
  for (const line of version.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (CLAUDE_NATIVE_IMPORT_VERSIONS.has(trimmed)) return trimmed
    const first = trimmed.split(/\s+/u)[0]
    if (first && CLAUDE_NATIVE_IMPORT_VERSIONS.has(first)) return first
  }
  return undefined
}

/** The directory `claude --resume` reads. The child and the importer share it. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR
  if (env.HOME) return join(env.HOME, '.claude')
  return undefined
}

/** `<cwd>` with every character outside `[A-Za-z0-9]` turned into `-`. */
export function claudeProjectKey(cwd: string): string {
  return Array.from(cwd, (ch) => (/[A-Za-z0-9]/u.test(ch) ? ch : '-')).join('')
}

/** The exact public profile this import will bind. Unsupported roles and parts are refused first. */
export function validateClaudeContextTransfer(request: ContextTransferRequest): AgentProfile {
  ContextTransferRequestSchema.parse(request)
  if (!request.profile || canonicalAgentProfileDigest(request.profile) !== request.plan.destination.profileDigest
    || request.plan.destination.runner !== 'claude-code'
    || (request.profile.harness !== undefined && request.profile.harness !== 'claude-code')) {
    throw new BackendError('Claude Code native context import requires the exact frozen public Claude Code profile', 'capability_denied')
  }
  if (!request.workspace?.cwd || request.workspace.cwd.base !== 'host') {
    throw new BackendError('Claude Code native context import requires an explicit existing host workspace cwd', 'capability_denied')
  }
  workspaceCwdPathForBase(request.workspace.cwd, 'host', 'Claude Code context transfer')
  claudeTranscriptRecords(request, '00000000-0000-4000-8000-000000000000', request.workspace.cwd.path, '2.1.334')
  return request.profile
}

/** Stable across a retry: the stored native id and a new prepare must name the same session. */
export function claudeImportedSessionId(sessionId: string, operationId: string): string {
  const hex = createHash('sha256').update(sessionId).update('\0').update(operationId).digest('hex').slice(0, 32).split('')
  hex[12] = '4'
  if (!'89ab'.includes(hex[16] ?? '')) hex[16] = '8'
  const value = hex.join('')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

export class ClaudeContextTransfer implements PreparedContextTransfer {
  readonly profileMaterialization?: ProfileMaterializationReceipt
  private readonly nativeSessionId: string
  private readonly createdAt = new Date().toISOString()
  private closed = false

  constructor(private readonly launch: {
    cwd: string
    request: ContextTransferRequest
    version: string
    configDir: string
    release(): void
    receipt?: ProfileMaterializationReceipt
  }) {
    this.profileMaterialization = launch.receipt
    this.nativeSessionId = claudeImportedSessionId(
      launch.request.plan.destination.sessionId,
      launch.request.operationId,
    )
  }

  async createSession(): Promise<{ nativeSessionId: string; createdAt: string }> {
    return { nativeSessionId: this.nativeSessionId, createdAt: this.createdAt }
  }

  async importHistory(nativeSessionId: string): Promise<void> {
    if (nativeSessionId !== this.nativeSessionId) {
      throw new BackendError('Claude Code native context import was asked to write a different session than it allocated', 'capability_denied')
    }
    const records = claudeTranscriptRecords(this.launch.request, nativeSessionId, this.launch.cwd, this.launch.version)
    const directory = join(this.launch.configDir, 'projects', claudeProjectKey(this.launch.cwd))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(join(directory, `${nativeSessionId}.jsonl`), `${records.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.launch.release()
  }
}

/**
 * The main-chain records a Claude 2.1.334 `--resume` sent onward.
 * Text parts only. One user record holds its parts as one string; an
 * assistant record holds one text part per selected part.
 */
function claudeTranscriptRecords(
  request: ContextTransferRequest,
  sessionId: string,
  cwd: string,
  version: string,
): Record<string, unknown>[] {
  const messages = request.plan.context.messages
  let previous: string | null = null
  let lastUser = ''
  const records: Record<string, unknown>[] = messages.map((message, index): Record<string, unknown> => {
    if (message.role !== 'user' && message.role !== 'assistant') {
      throw new BackendError('Claude Code native context import cannot represent this selected message role', 'capability_denied')
    }
    const texts = message.parts.map((part) => selectedText(part))
    const id = derivedUuid(sessionId, `message:${index}`)
    const timestamp = typeof message.timestamp === 'string' ? message.timestamp : new Date().toISOString()
    const common = {
      parentUuid: previous,
      isSidechain: false,
      type: message.role,
      uuid: id,
      timestamp,
      userType: 'external',
      entrypoint: 'sdk-cli',
      cwd,
      sessionId,
      version,
      gitBranch: 'HEAD',
    }
    previous = id
    if (message.role === 'user') {
      const content = texts.join('\n')
      lastUser = content
      return {
        ...common,
        permissionMode: 'bypassPermissions',
        promptId: derivedUuid(sessionId, `prompt:${index}`),
        promptSource: 'sdk',
        turnOrigin: 'sdk',
        message: { role: 'user', content },
      }
    }
    return {
      ...common,
      requestId: `req_${createHash('sha256').update(`${sessionId}:${index}`).digest('hex').slice(0, 16)}`,
      message: {
        role: 'assistant',
        model: request.plan.destination.model ?? request.profile?.model?.default ?? 'sonnet',
        id: `msg_${createHash('sha256').update(`${sessionId}:msg:${index}`).digest('hex').slice(0, 16)}`,
        type: 'message',
        content: texts.map((text) => ({ type: 'text', text })),
        stop_reason: 'end_turn',
        stop_sequence: null,
        stop_details: null,
        diagnostics: null,
        usage: {
          input_tokens: 12,
          output_tokens: 8,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }
  })
  records.push({
    type: 'last-prompt',
    lastPrompt: lastUser,
    leafUuid: previous,
    sessionId,
  })
  return records
}

function selectedText(part: unknown): string {
  if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'text'
    && 'text' in part && typeof part.text === 'string') {
    return part.text
  }
  throw new BackendError('Claude Code native context import does not yet support selected non-text parts', 'capability_denied')
}

function derivedUuid(sessionId: string, label: string): string {
  const hex = createHash('sha256').update(sessionId).update('\0').update(label).digest('hex').slice(0, 32).split('')
  hex[12] = '4'
  if (!'89ab'.includes(hex[16] ?? '')) hex[16] = '8'
  const value = hex.join('')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}
