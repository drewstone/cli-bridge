import type { AgentProfileConfigValue, AgentProfileSecretProvider } from '@tangle-network/agent-interface'
import type { StartServerOptions } from './server-options.js'
import type { RunSnapshot } from './runs/types.js'
import { BackendError, type ChatRequest } from './backends/types.js'
import { RUNTIME_COORDINATION_ENV_NAME } from './sessions/retained/contract.js'

// A cloned request retains its attachment identity. Neither the values nor the provider enter JSON.
const credentials = new WeakMap<object, Map<string, string>>()
const protectedValues = new WeakMap<object, Set<string>>()
const privateMcpBackends = new Set(['claude', 'claude-code', 'codex', 'opencode'])

export function privateMcpCredentials(request: ChatRequest): ReadonlyMap<string, string> | undefined {
  return request.runtime_attachments && credentials.get(request.runtime_attachments)
}

/** Values every filter removes, and why the run keeps no retained copy when it keeps none. */
export interface RunRedaction { values: readonly string[]; withheld?: string }
/** The transport consumes this private snapshot before parsing or retaining child output. */
export type PrivateRunRedactionObserver = (run: Omit<Parameters<NonNullable<StartServerOptions['onRunRedaction']>>[0], 'redact'>, values: readonly string[], request: ChatRequest) => RunRedaction | undefined
export function privateExecutionRedaction(request: ChatRequest, run: Pick<RunSnapshot, 'id' | 'requestDigest'>, profileDigest: string | null, observe?: PrivateRunRedactionObserver): RunRedaction {
  const values = [...new Set([
    ...(privateMcpCredentials(request)?.values() ?? []),
    ...(request.runtime_attachments && protectedValues.get(request.runtime_attachments) || []),
    ...(request.runtimeCoordinationBearer ? [request.runtimeCoordinationBearer] : []),
  ])]
  const observed = observe?.({ runId: run.id, requestDigest: run.requestDigest, sessionId: request.session_id ?? null,
    profileDigest, cwd: request.cwd ?? null }, values, request)
  return { ...observed, values: [...new Set([...values, ...(observed?.values ?? [])])] }
}

/** Host-owned grants share the existing private attachment identity, never its JSON value. */
export function protectExecutionValues(request: ChatRequest, values: readonly string[]): () => void {
  request.runtime_attachments ??= { mcp: {} }
  const identity = request.runtime_attachments
  const protected_ = protectedValues.get(identity) ?? new Set<string>()
  for (const value of values) protected_.add(value)
  protectedValues.set(identity, protected_)
  return () => {
    for (const value of values) protected_.delete(value)
    if (protected_.size === 0) protectedValues.delete(identity)
  }
}

/** Resolve only declared MCP references into a supported harness's private local config. */
export async function preparePrivateMcp(
  request: ChatRequest,
  provider: AgentProfileSecretProvider | undefined,
  backend: string,
  signal: AbortSignal,
  retainedEndpoint?: (url: string) => boolean,
): Promise<(() => void) | undefined> {
  const references = new Map<string, { header: boolean }>()
  // Runtime attachments resolve through the same host port; their coordination token is the request bearer.
  const attached = Object.values(request.runtime_attachments?.mcp ?? {})
  for (const server of [...Object.values(request.agent_profile?.mcp ?? {}), ...attached]) {
    if (server.enabled === false) continue
    for (const value of server.args ?? []) {
      if (value.kind === 'secret-ref') throw new BackendError('MCP secrets cannot appear in argv; use env or headers', 'parse_error')
    }
    for (const [kind, values] of [['env', server.env], ['headers', server.headers]] as const) {
      for (const value of Object.values(values ?? {})) {
        if (value.kind !== 'secret-ref' || (value.key === RUNTIME_COORDINATION_ENV_NAME && attached.includes(server))) continue
        // A retained process can outlive the turn. Only the registered relay can own its credentials.
        if (retainedEndpoint && (kind !== 'headers' || !attached.includes(server) ||
          !server.url || !retainedEndpoint(server.url))) {
          throw new BackendError('Retained MCP credentials require a registered private HTTP attachment', 'not_configured')
        }
        if (value.format !== undefined && value.format !== 'raw' && value.format !== 'bearer')
          throw new BackendError('MCP secret reference format must be raw or bearer', 'parse_error')
        references.set(value.key, { header: kind === 'headers' || references.get(value.key)?.header === true })
      }
    }
  }
  if (!references.size) return
  if (!provider) throw new BackendError('This Bridge has no host-owned MCP secret provider', 'not_configured')
  if (!privateMcpBackends.has(backend) || request.execution?.kind === 'sandbox')
    throw new BackendError(`Private MCP credentials require a local Claude, Codex, or OpenCode private config; backend ${JSON.stringify(backend)} is unsupported for this execution`, 'not_configured')
  const values = new Map<string, string>()
  for (const [key, { header }] of references) {
    signal.throwIfAborted()
    let value: string | undefined
    try { value = await provider.get(key) }
    catch { throw new BackendError(`MCP secret ${JSON.stringify(key)} could not be resolved by its host`, 'not_configured') }
    signal.throwIfAborted()
    if (typeof value !== 'string' || !value.trim() || value.length > 16 * 1024 || value.includes('\0') || (header && /[\r\n]/u.test(value)))
      throw new BackendError(`MCP secret ${JSON.stringify(key)} is missing or invalid for its declared destination`, 'not_configured')
    values.set(key, value)
  }
  request.runtime_attachments ??= { mcp: {} }
  const identity = request.runtime_attachments
  credentials.set(identity, values)
  return () => { credentials.delete(identity); values.clear() }
}

/** Backend admission is checked again at the only boundary that writes private MCP config. */
export function resolvePrivateMcpValue(
  value: AgentProfileConfigValue,
  destination?: { backend: string; privateMcpConfig: boolean; secrets?: ReadonlyMap<string, string> },
): string | undefined {
  if (value?.kind !== 'secret-ref' || !destination?.secrets?.has(value.key)) return
  if (!destination.privateMcpConfig || !privateMcpBackends.has(destination.backend))
    throw new BackendError('MCP credentials cannot be written to a nonprivate backend config', 'parse_error')
  const raw = destination.secrets.get(value.key)!
  return value.format === 'bearer' ? `Bearer ${raw}` : raw
}
