import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import {
  AgentInteractiveSessionPromptAcknowledgementSchema,
  type AgentInteractiveSessionPromptAcknowledgement,
  type AgentInteractiveSessionPromptCommand,
} from '@tangle-network/agent-interface/environment-provider'
import { InteractiveError } from './error.js'
import type { Pty } from './pty.js'

const ENTER_DELAY_MS = 150
// Store two digests and an outcome per prompt. Reject new work before discarding evidence.
const MAX_PROMPTS = 10_000
const MAX_PENDING = 64
const MAX_PENDING_BYTES = 4 * 1024 * 1024

interface Submission {
  readonly digest: string
  written: boolean | Promise<boolean>
}

/** One process, including every reattachment and generation of control. */
export class TerminalPrompts {
  private readonly submissions = new Map<string, Submission>()
  private typing = Promise.resolve()
  private pending = 0
  private pendingBytes = 0
  private uncertain = false

  get busy(): boolean { return this.pending > 0 }

  digest(operationId: string): string | undefined {
    return this.submissions.get(canonicalCandidateDigest(operationId))?.digest
  }

  async submit(
    command: AgentInteractiveSessionPromptCommand,
    pty: Pty,
    authorize: () => void,
  ): Promise<AgentInteractiveSessionPromptAcknowledgement> {
    const { operationId, requestDigest, ref, control } = command
    const key = canonicalCandidateDigest(operationId)
    const prior = this.submissions.get(key)
    const base = { operationId, requestDigest, ref, control }
    if (prior && prior.digest !== requestDigest) {
      return AgentInteractiveSessionPromptAcknowledgementSchema.parse({
        ...base, status: 'conflict', existingRequestDigest: prior.digest,
      })
    }
    if (!prior) {
      authorize()
      if (this.uncertain) throw new InteractiveError('A previous paste may remain on screen. Continue in the terminal.', 409, 'prompt_uncertain')
      if (this.submissions.size >= MAX_PROMPTS) {
        throw new InteractiveError('Prompt history is full for this process. Continue in the terminal.', 409, 'prompt_limit')
      }
    }
    const waiting = typeof prior?.written !== 'boolean'
    const bytes = waiting ? Buffer.byteLength(command.prompt) : 0
    // Bound HTTP waiters too. Replaying a settled result needs no place in this queue.
    if (waiting && (this.pending >= MAX_PENDING || this.pendingBytes + bytes > MAX_PENDING_BYTES)) {
      throw new InteractiveError('The terminal queue is full. Retry only this exact operation.', 409, 'prompt_queue_full')
    }
    let submission = prior
    if (!submission) {
      // Reserve before the first write. Duplicate requests wait on this very promise.
      const delivery = this.typing.then(() => this.deliver(command.prompt, pty, authorize))
      submission = { digest: requestDigest, written: delivery }
      this.submissions.set(key, submission)
      const record = submission
      this.typing = delivery.then((written) => { record.written = written })
    }
    if (waiting) {
      this.pending++
      this.pendingBytes += bytes
    }
    let confirmed: boolean
    try {
      confirmed = await submission.written
    } finally {
      if (waiting) {
        this.pending--
        this.pendingBytes -= bytes
      }
    }
    if (!confirmed) {
      // The SDK allows only an exact same-operation retry. It polls this outcome, never retypes.
      return AgentInteractiveSessionPromptAcknowledgementSchema.parse({
        ...base, status: 'unknown', retryable: true, message: 'Terminal submission unconfirmed. Check the terminal before continuing.',
      })
    }
    return AgentInteractiveSessionPromptAcknowledgementSchema.parse({ ...base, status: prior ? 'replayed' : 'accepted' })
  }

  private async deliver(prompt: string, pty: Pty, authorize: () => void): Promise<boolean> {
    if (this.uncertain) return false
    let began = false
    try {
      authorize()
      const safe = prompt.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '')
      began = true
      if (await pty.writeConfirmed(`\x1b[200~${safe}\x1b[201~`)) {
        await new Promise((resolve) => setTimeout(resolve, ENTER_DELAY_MS))
        authorize()
        if (await pty.writeConfirmed('\r')) return true
      }
    } catch { /* A queued claim may expire or change while the terminal is busy. */ }
    // Never submit a partial draft by pressing Enter for a later automated prompt.
    if (began) this.uncertain = true
    return false
  }
}
