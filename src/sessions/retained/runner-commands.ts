/**
 * The commands a retained session's runner offers: its built-ins and the user's and project's own.
 *
 * The runner is asked, never the disk: which files count as commands is the runner's rule. A session's live
 * runner answers when it can. Otherwise the backend answers from a short-lived runner started the way the
 * session's runner starts, without the session's agent profile, MCP servers or environment, so a read writes
 * nothing into the workspace and binds no live service. A session with an agent profile therefore lists what the
 * runner finds without the profile's launch flags.
 */
import type { BackendRegistry } from '../../backends/registry.js'
import type { ChatRequest, NativeRunnerCommand, NativeSession, NativeSessionBackend } from '../../backends/types.js'
import type { RetainedSessionRecord } from '../store.js'
import { retainedExecutionSchema } from './contract.js'
import { RetainedSessionError } from './types.js'

/** A menu opens often; the runner's files change rarely. */
const FRESH_MS = 30_000

export class RunnerCommands {
  private readonly recent = new Map<string, { at: number; commands: NativeRunnerCommand[] }>()

  constructor(
    private readonly registry: BackendRegistry,
    /** The host jail a request of this session runs under; a jailed session's runner is asked inside its jail. */
    private readonly resolveJail?: (request: ChatRequest, backend: string) => ChatRequest['jailSpec'],
  ) {}

  /** `live` is the session's running runner, when it has one. */
  async list(record: RetainedSessionRecord, signal?: AbortSignal, live?: NativeSession | null): Promise<NativeRunnerCommand[]> {
    if (record.status === 'closed' || record.status === 'cancelled')
      throw new RetainedSessionError(`retained session ${JSON.stringify(record.id)} is ${record.status}`, 409, 'invalid_state')
    const now = Date.now()
    for (const [id, entry] of this.recent) if (now - entry.at > FRESH_MS) this.recent.delete(id)
    const known = this.recent.get(record.id)
    if (known) return known.commands
    if (live?.commands && !live.isClosed()) {
      const commands = await live.commands(signal)
      this.recent.set(record.id, { at: Date.now(), commands })
      return commands
    }
    const backend = this.registry.byName(record.backend) as Partial<NativeSessionBackend> | null
    if (!backend?.nativeCommands)
      throw new RetainedSessionError(`backend ${JSON.stringify(record.backend)} does not report its runner's commands`, 501, 'capability_denied')
    const execution = record.metadata.execution === undefined ? undefined : retainedExecutionSchema.safeParse(record.metadata.execution)
    if (execution && !execution.success)
      throw new RetainedSessionError('retained execution configuration is no longer supported by this bridge', 409, 'unknown_session')
    const mode = record.metadata.mode
    const request: ChatRequest = {
      model: record.model,
      messages: [],
      ...(record.metadata.host_configuration === 'user' ? { hostConfiguration: 'user' as const } : {}),
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(typeof mode === 'string' ? { mode: mode as ChatRequest['mode'] } : {}),
      ...(execution ? { execution: execution.data as ChatRequest['execution'] } : {}),
    }
    const jailSpec = this.resolveJail?.(request, record.backend)
    if (jailSpec) request.jailSpec = jailSpec
    const commands = await backend.nativeCommands(request, signal)
    this.recent.set(record.id, { at: Date.now(), commands })
    return commands
  }
}
