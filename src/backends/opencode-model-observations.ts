import { nativeIdentifier, nativeObject } from '../lib/native-state.js'

export const OPENCODE_MODEL_SIGNAL = 'cli-bridge.opencode-model'

/** Pair native assistant metadata with a completed step printed by this run. */
export class OpencodeModelObservations {
  private readonly models = new Map<string, string>()
  private readonly steps = new Set<string>()
  private readonly reported = new Set<string>()

  observe(event: Record<string, unknown>, rootSession?: string): string | undefined {
    const match = this.match(event, rootSession)
    return match?.first ? match.model : undefined
  }

  /** Retained OpenCode emits the same assistant and step in separate server events. */
  observeRetained(event: Record<string, unknown>, rootSession: string | null) {
    if (!rootSession) return
    const props = nativeObject(event.properties)
    if (event.type === 'message.updated') {
      const info = nativeObject(props.info)
      if (info.role !== 'assistant') return
      return this.match({
        type: OPENCODE_MODEL_SIGNAL, sessionID: info.sessionID, messageID: info.id,
        providerID: info.providerID, modelID: info.modelID,
      }, rootSession)
    }
    if (event.type !== 'message.part.updated') return
    const part = nativeObject(props.part)
    if (part.synthetic === true) return
    return this.match({ type: 'step_finish', sessionID: part.sessionID, part }, rootSession)
  }

  private match(event: Record<string, unknown>, rootSession?: string) {
    const sessionID = nativeIdentifier(event.sessionID)
    if (!sessionID || (rootSession && sessionID !== rootSession)) return

    let key: string
    if (event.type === OPENCODE_MODEL_SIGNAL) {
      const messageID = nativeIdentifier(event.messageID)
      const providerID = nativeIdentifier(event.providerID)
      const modelID = nativeIdentifier(event.modelID)
      if (!messageID || !providerID || !modelID) return
      key = `${sessionID}\0${messageID}`
      this.models.set(key, `${providerID}/${modelID}`)
    } else {
      const part = nativeObject(event.part)
      if (!rootSession || event.type !== 'step_finish' || part.type !== 'step-finish' || part.sessionID !== sessionID) return
      const messageID = nativeIdentifier(part.messageID)
      if (!messageID) return
      key = `${sessionID}\0${messageID}`
      this.steps.add(key)
    }

    const model = this.models.get(key)
    if (!model || !this.steps.has(key)) return
    const first = !this.reported.has(model)
    this.reported.add(model)
    return { model, first }
  }
}
