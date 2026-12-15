import type { ChatRequest, RetainedLaunchCapture } from '../backends/types.js'
import { privateExecutionRedaction } from '../private-mcp.js'
import type { NativeRunCapture, RunSnapshot } from '../runs/types.js'
import { captureTerminalNativeFamily } from './native-capture.js'
import { privateCopyRedactor, retainedProcessCapture } from './raw-capture.js'
import type { Spawner, SpawnResult } from './types.js'

/**
 * A server's one child and redactor survive turn handoffs together. Per-turn snapshots name the
 * observed message in that exact server's private database. Its actual exit seals the frame stream.
 */
export function retainedOpenCodeCapture(
  { root, snapshot: first }: RetainedLaunchCapture,
  request: ChatRequest, cwd: string, bin: string, spawner: Spawner, launchSecrets: string[],
) {
  const profileDigest = request.profile_materialization_receipt?.effectiveProfileDigest ?? null
  const values = [...privateExecutionRedaction(request, first, profileDigest).values, ...launchSecrets]
  const redactor = privateCopyRedactor(values)
  const raw = retainedProcessCapture(first, 'opencode', cwd, root, values)
  let store: SpawnResult['effectiveNativeStore']
  let closing = false
  let pending: Promise<NativeRunCapture> | undefined
  let lastMessageId: string | undefined
  let latest: { runId: string; requestDigest: string; capture: NativeRunCapture } | undefined
  const unavailable = (reason: string): NativeRunCapture => ({ status: 'unavailable', reason })
  return {
    async spawn(...args: Parameters<Spawner>) {
      const spawned = await raw.start(() => spawner(...args))
      store = spawned.effectiveNativeStore
      return spawned
    },
    async turn(snapshot: RunSnapshot, sessionId: string | null, messageId: string | null): Promise<NativeRunCapture> {
      if (closing || pending || !sessionId || !messageId || messageId === lastMessageId ||
        snapshot.sessionId !== first.sessionId || snapshot.sessionId !== request.session_id)
        return unavailable('native-execution-binding-unavailable')
      lastMessageId = messageId
      try {
        const process = raw.observe(sessionId)
        if (!process) return unavailable('native-live-process-unavailable')
        pending = captureTerminalNativeFamily({
          snapshot, backend: 'opencode', cwd, profileDigest, store, root, messageId, opencodeExecutable: bin,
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
        await raw.close({ latestSnapshot: latest })
      } finally { redactor.close() }
    },
  }
}
