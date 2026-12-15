import type { ChatRequest, NativeSession, RetainedLaunchCapture } from '../backends/types.js'
import { privateExecutionRedaction } from '../private-mcp.js'
import type { NativeRunCapture, RunSnapshot } from '../runs/types.js'
import { captureTerminalNativeFamily, type NativeJournalCursor } from './native-capture.js'
import { privateCopyRedactor, retainedProcessCapture } from './raw-capture.js'
import type { Spawner, SpawnResult } from './types.js'

/**
 * The same child and redactor survive handoffs. Each turn commits either an observed database
 * message or a strict extension of the last journal snapshot. Only child exit seals the frame stream.
 */
export function retainedNativeCapture(
  { root, snapshot: first, observe }: RetainedLaunchCapture,
  request: ChatRequest, cwd: string, backend: 'codex' | 'claude-code' | 'opencode',
  spawner: Spawner, launchSecrets: string[], bin?: string,
) {
  const profileDigest = request.profile_materialization_receipt?.effectiveProfileDigest ?? null
  const values = [...privateExecutionRedaction(request, first, profileDigest).values, ...launchSecrets]
  const redactor = privateCopyRedactor(values)
  const raw = root && retainedProcessCapture(first, backend, cwd, root, values)
  const journal: NativeJournalCursor | undefined = backend === 'opencode' ? undefined : {}
  let store: SpawnResult['effectiveNativeStore']
  let closing = false
  let pending: Promise<NativeRunCapture> | undefined
  let lastMessageId: string | undefined
  let latest: { runId: string; requestDigest: string; capture: NativeRunCapture } | undefined
  const unavailable = (reason: string): NativeRunCapture => ({ status: 'unavailable', reason })
  return {
    bind(native: NativeSession) {
      return (snapshot: RunSnapshot) => this.turn(snapshot, native.providerSessionId())
    },
    async spawn(...args: Parameters<Spawner>) {
      const spawned = await (raw ? raw.start(() => spawner(...args)) : spawner(...args))
      store = spawned.effectiveNativeStore
      return spawned
    },
    async turn(snapshot: RunSnapshot, sessionId: string | null, messageId?: string | null): Promise<NativeRunCapture> {
      if (closing || pending || !sessionId || (!journal && (!messageId || messageId === lastMessageId)) ||
        snapshot.sessionId !== first.sessionId || snapshot.sessionId !== request.session_id)
        return unavailable('native-execution-binding-unavailable')
      lastMessageId = messageId ?? undefined
      try {
        if (observe && snapshot.sessionId && profileDigest && store?.basis === 'host-jail' && store.harness === backend) {
          observe({ runId: snapshot.id, requestDigest: snapshot.requestDigest, sessionId: snapshot.sessionId,
            profileDigest, cwd, nativeSessionId: sessionId, store }, values)
        }
        if (!raw || !root) return unavailable('native-capture-not-configured')
        const process = raw.observe(sessionId)
        if (!process) return unavailable('native-live-process-unavailable')
        pending = captureTerminalNativeFamily({
          snapshot, backend, cwd, profileDigest, store, root, messageId: messageId ?? undefined, journal, opencodeExecutable: bin,
          nativeSessionIds: [sessionId], processIds: [process.captureId], processes: [process],
          redact: redactor.redact,
        })
        const capture = await pending
        latest = { runId: snapshot.id, requestDigest: snapshot.requestDigest, capture }
        return capture
      } catch {
        return unavailable('native-capture-failed')
      } finally { pending = undefined }
    },
    async close() {
      closing = true
      try {
        await pending?.catch(() => {})
        if (raw) await raw.close({ latestSnapshot: latest })
      } finally { redactor.close() }
    },
  }
}
