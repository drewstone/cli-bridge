import { BackendReportedFailureError } from './error-shape.js'
import type { ChatDelta } from '../backends/types.js'
import { finalJson, isJsonObject } from './final-json.js'

/** Native adapters identify assistant text; JSON is decoded once, after successful source drain. */
export class FinalOutput {
  private text = ''
  private native: string | undefined

  observe(delta: ChatDelta): void {
    if (delta.tool_calls?.length) { this.text = ''; this.native = undefined }
    if (delta.content) this.text += delta.content
    if (delta.final_text !== undefined) this.native = delta.final_text
  }

  /**
   * `required` is a run that asked for `json_object`: final-json.ts decides it, and the answer is an object because
   * that is what the request names. A chat answer is a result only when it is JSON or has a json fence; one that
   * merely ends in an example object is not.
   */
  result(required: boolean): { final_output: unknown } | undefined {
    const text = (this.native ?? this.text).trim()
    if (required) {
      try {
        const value = finalJson(text)
        if (isJsonObject(value)) return { final_output: value }
      } catch { /* refused below */ }
      throw new BackendReportedFailureError('Harness completed without a final JSON object', 'HARNESS_OUTPUT_INVALID')
    }
    const whole = text.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')
    const fenced = [...text.matchAll(/```json[ \t]*\n([\s\S]*?)\n```/gi)].at(-1)?.[1]
    for (const candidate of fenced === undefined ? [whole] : [whole, fenced]) {
      try { return { final_output: JSON.parse(candidate) } } catch { continue }
    }
    return undefined
  }
}
