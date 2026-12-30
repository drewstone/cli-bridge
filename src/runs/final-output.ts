import { BackendReportedFailureError } from './error-shape.js'
import type { ChatDelta } from '../backends/types.js'
import { finalJson } from './final-json.js'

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
   * `required` is a run that asked for `json_object`: one message, decided by the rule in final-json.ts, and an
   * object because that is what the request names. A chat answer settles only when it is JSON or labels it; one
   * that merely ends in an example object is not a result.
   */
  result(required: boolean): { final_output: unknown } | undefined {
    const text = (this.native ?? this.text).trim()
    let value: unknown
    try {
      value = required || /^```|```json/i.test(text) ? finalJson(text) : JSON.parse(text)
    } catch { value = undefined }
    if (value !== undefined && (!required || (value && typeof value === 'object' && !Array.isArray(value)))) return { final_output: value }
    if (required)
      throw new BackendReportedFailureError('Harness completed without a final JSON object', 'HARNESS_OUTPUT_INVALID')
    return undefined
  }
}
