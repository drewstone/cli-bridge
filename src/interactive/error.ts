/** A refusal the interactive HTTP API can report directly. */
export class InteractiveError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 410 | 500 | 503, readonly code: string) {
    super(message)
  }
}
