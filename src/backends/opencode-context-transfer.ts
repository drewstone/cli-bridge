/**
 * Native history import through OpenCode's own `opencode import`.
 *
 * The file is the export document `opencode import` decodes (session info plus
 * v1 message and text parts). That shape was imported by OpenCode 1.19.6 and a
 * later `opencode run -s <id>` sent those turns to the model. Exact version
 * qualification is owned by tests/opencode-context-transfer-real.test.ts.
 */
import { createHash } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ContextTransferRequestSchema,
  canonicalAgentProfileDigest,
  workspaceCwdPathForBase,
  type AgentProfile,
  type ContextTransferRequest,
} from '@tangle-network/agent-interface'
import { BackendError, type PreparedContextTransfer, type ProfileMaterializationReceipt } from './types.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { waitForHarnessExit } from './process-lines.js'
import type { Spawner } from '../executors/types.js'
import { ensurePrivateDataDirectory } from '../runtime/single-instance.js'

/**
 * OpenCode versions whose `opencode import` of an export document passed
 * tests/opencode-context-transfer-real.test.ts. Add a version only after that
 * test passes against it (`opencode --version`, or OPENCODE_BIN).
 */
export const OPENCODE_NATIVE_IMPORT_VERSIONS: ReadonlySet<string> = new Set(['1.19.6'])

const IMPORT_TIMEOUT_MS = 60_000

export function qualifiedOpenCodeVersion(version: string | undefined): string | undefined {
  if (!version) return undefined
  for (const line of version.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (OPENCODE_NATIVE_IMPORT_VERSIONS.has(trimmed)) return trimmed
    const last = trimmed.split(/\s+/u).at(-1)
    if (last && OPENCODE_NATIVE_IMPORT_VERSIONS.has(last)) return last
  }
  return undefined
}

/**
 * One store for the import and every later `run` of this bridge session.
 *
 * The real binary keeps sessions under XDG_DATA_HOME. The on-PATH
 * opencode-isolated wrapper, when OPENCODE_RUNTIME_ID is set, keeps them in
 * its series directory and replaces XDG_DATA_HOME. Setting both makes the
 * import and the resume agree for whichever binary is on the path. Without a
 * retained state directory the wrapper id is the only addition, which is the
 * pre-import launch.
 */
export function opencodeSeriesStoreEnv(sessionId: string, stateDir?: string): NodeJS.ProcessEnv {
  const runtimeId = sessionId.replace(/[^A-Za-z0-9_.-]/g, '-')
  if (!stateDir) return { OPENCODE_RUNTIME_ID: runtimeId }
  const dataHome = ensurePrivateDataDirectory(join(stateDir, createHash('sha256').update(sessionId).digest('hex')))
  return { OPENCODE_RUNTIME_ID: runtimeId, XDG_DATA_HOME: dataHome }
}

/** The exact public profile this import will bind. Unsupported roles and parts are refused first. */
export function validateOpenCodeContextTransfer(request: ContextTransferRequest): AgentProfile {
  ContextTransferRequestSchema.parse(request)
  if (!request.profile || canonicalAgentProfileDigest(request.profile) !== request.plan.destination.profileDigest
    || request.plan.destination.runner !== 'opencode'
    || (request.profile.harness !== undefined && request.profile.harness !== 'opencode')) {
    throw new BackendError('OpenCode native context import requires the exact frozen public OpenCode profile', 'capability_denied')
  }
  if (!request.workspace?.cwd || request.workspace.cwd.base !== 'host') {
    throw new BackendError('OpenCode native context import requires an explicit existing host workspace cwd', 'capability_denied')
  }
  workspaceCwdPathForBase(request.workspace.cwd, 'host', 'OpenCode context transfer')
  const { providerID, modelID } = openCodeModel(request)
  openCodeExportMessages(request, 'ses_pending', providerID, modelID)
  return request.profile
}

/** Stable across a retry: the stored native id and a new prepare must name the same session. */
export function openCodeImportedSessionId(sessionId: string, operationId: string): string {
  const digest = createHash('sha256').update(sessionId).update('\0').update(operationId).digest('hex')
  return `ses_${digest.slice(0, 24)}`
}

export class OpencodeContextTransfer implements PreparedContextTransfer {
  readonly profileMaterialization?: ProfileMaterializationReceipt
  private readonly nativeSessionId: string
  private readonly createdAt = new Date().toISOString()
  private file: string | undefined
  private closed = false

  constructor(private readonly launch: {
    bin: string
    spawner: Spawner
    cwd: string
    request: ContextTransferRequest
    version: string
    stateDir: string
    release(): void
    receipt?: ProfileMaterializationReceipt
  }) {
    this.profileMaterialization = launch.receipt
    this.nativeSessionId = openCodeImportedSessionId(
      launch.request.plan.destination.sessionId,
      launch.request.operationId,
    )
  }

  async createSession(): Promise<{ nativeSessionId: string; createdAt: string }> {
    return { nativeSessionId: this.nativeSessionId, createdAt: this.createdAt }
  }

  async importHistory(nativeSessionId: string): Promise<void> {
    if (nativeSessionId !== this.nativeSessionId) {
      throw new BackendError('OpenCode native context import was asked to write a different session than it allocated', 'capability_denied')
    }
    const sessionId = this.launch.request.plan.destination.sessionId
    const dataHome = opencodeSeriesStoreEnv(sessionId, this.launch.stateDir).XDG_DATA_HOME
    if (!dataHome) throw new BackendError('OpenCode native context import requires the retained host executor state directory', 'capability_denied')
    const { providerID, modelID } = openCodeModel(this.launch.request)
    const document = {
      info: {
        id: nativeSessionId,
        slug: 'imported',
        projectID: 'global',
        directory: this.launch.cwd,
        path: this.launch.cwd,
        title: 'imported',
        agent: 'build',
        model: { id: modelID, providerID, variant: 'default' },
        version: this.launch.version,
        summary: { additions: 0, deletions: 0, files: 0 },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.parse(this.createdAt), updated: Date.parse(this.createdAt) },
      },
      messages: openCodeExportMessages(this.launch.request, nativeSessionId, providerID, modelID),
    }
    const file = join(dataHome, `import-${nativeSessionId}.json`)
    this.file = file
    writeFileSync(file, JSON.stringify(document), { mode: 0o600 })
    let spawned: Awaited<ReturnType<Spawner>> | undefined
    const stdout = new BoundedDiagnosticBuffer()
    const stderr = new BoundedDiagnosticBuffer()
    try {
      spawned = await this.launch.spawner(this.launch.bin, ['import', file], {
        cwd: this.launch.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: AbortSignal.timeout(IMPORT_TIMEOUT_MS),
        env: {
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          OPENCODE_DISABLE_AUTOUPDATE: '1',
          ...opencodeSeriesStoreEnv(sessionId, this.launch.stateDir),
        },
      })
      spawned.child.stdout?.on('data', (chunk) => stdout.append(chunk))
      spawned.child.stderr?.on('data', (chunk) => stderr.append(chunk))
      const exit = await waitForHarnessExit(spawned)
      const out = `${stdout.render()}\n${stderr.render()}`
      if (exit.code !== 0 || !out.includes(`Imported session: ${nativeSessionId}`)) {
        throw new BackendError(
          `opencode import did not acknowledge ${nativeSessionId} (exit ${exit.code ?? exit.signal}): ${out.trim()}`,
          'upstream',
        )
      }
    } finally {
      spawned?.release()
      this.unlinkFile()
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unlinkFile()
    this.launch.release()
  }

  private unlinkFile(): void {
    if (!this.file) return
    const file = this.file
    this.file = undefined
    try { unlinkSync(file) } catch { /* already removed */ }
  }
}

function openCodeModel(request: ContextTransferRequest): { providerID: string; modelID: string } {
  const route = request.plan.destination.model ?? request.profile?.model?.default ?? ''
  const spec = route.toLowerCase().startsWith('opencode/') ? route.slice('opencode/'.length) : route
  const slash = spec.indexOf('/')
  if (slash <= 0 || slash === spec.length - 1) {
    throw new BackendError('OpenCode native context import requires a provider/model destination', 'capability_denied')
  }
  return { providerID: spec.slice(0, slash), modelID: spec.slice(slash + 1) }
}

/** The v1 export messages a real `opencode import` on 1.19.6 accepted. Text parts only. */
function openCodeExportMessages(
  request: ContextTransferRequest,
  sessionID: string,
  providerID: string,
  modelID: string,
): Record<string, unknown>[] {
  const cwd = workspaceCwdPathForBase(request.workspace!.cwd, 'host', 'OpenCode context transfer')
  let previous: string | undefined
  return request.plan.context.messages.map((message, index) => {
    if (message.role !== 'user' && message.role !== 'assistant') {
      throw new BackendError('OpenCode native context import cannot represent this selected message role', 'capability_denied')
    }
    const stamp = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : Number.NaN
    const created = Number.isFinite(stamp) ? stamp : Date.now() + index
    const id = `msg_${createHash('sha256').update(`${sessionID}:${index}`).digest('hex').slice(0, 20)}`
    const parts = message.parts.map((part, partIndex) => ({
      type: 'text' as const,
      text: selectedText(part),
      id: `prt_${createHash('sha256').update(`${id}:${partIndex}`).digest('hex').slice(0, 20)}`,
      sessionID,
      messageID: id,
    }))
    const info: Record<string, unknown> = {
      id,
      sessionID,
      role: message.role,
      agent: 'build',
      time: message.role === 'assistant'
        ? { created, completed: created }
        : { created },
      ...(message.role === 'assistant'
        ? {
            parentID: previous,
            mode: 'build',
            path: { cwd, root: cwd },
            cost: 0,
            tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID,
            providerID,
            finish: 'stop',
          }
        : { model: { providerID, modelID } }),
    }
    previous = id
    return { info, parts }
  })
}

function selectedText(part: unknown): string {
  if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'text'
    && 'text' in part && typeof part.text === 'string') {
    return part.text
  }
  throw new BackendError('OpenCode native context import does not yet support selected non-text parts', 'capability_denied')
}
