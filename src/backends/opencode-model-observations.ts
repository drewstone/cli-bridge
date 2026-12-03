import { nativeIdentifier, nativeObject } from '../lib/native-state.js'

export const OPENCODE_MODEL_SIGNAL = 'cli-bridge.opencode-model'

/** Pair native assistant metadata with a completed step printed by this run. */
export class OpencodeModelObservations {
  private readonly models = new Map<string, string>()
  private readonly steps = new Set<string>()
  private readonly reported = new Set<string>()

  observe(event: Record<string, unknown>, rootSession?: string): string | undefined {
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
    if (!model || !this.steps.has(key) || this.reported.has(model)) return
    this.reported.add(model)
    return model
  }
}
