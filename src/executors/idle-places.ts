/**
 * Places held by runners that only wait for their session's next turn. When a spawn or a turn waits for a place, the
 * longest idle runner that can be ended is ended, one for each waiter, and its place goes to the waiter.
 *
 * The holder says whether it can be ended now and ends it. One that cannot (its next turn has come, a command of it still
 * runs) keeps its turn in line and is asked again while somebody waits.
 */

/** How one idle runner is ended; its session goes on in a new process at its next turn. */
export interface IdleRunner {
  /** Answers at once. `end` follows in the same tick, so what was true here is still true there. */
  canEnd(): boolean
  /** Resolves true once the process is gone, and false when it was left alone. */
  end(): Promise<boolean>
}

const ASK_AGAIN_MS = 500

export class IdlePlaces {
  /** Longest idle first. */
  private readonly idle = new Map<object, IdleRunner>()
  private readonly ending = new Set<object>()
  private again: NodeJS.Timeout | null = null

  constructor(
    /** How many places must come back before every waiter has one. */
    private readonly wanted: () => number,
    /** Whether a waiter could take this place. */
    private readonly helps: (place: object) => boolean = () => true,
  ) {}

  offer(place: object, runner: IdleRunner): void {
    this.idle.delete(place)
    this.idle.set(place, runner)
    this.reclaim()
  }

  /** The runner works again. */
  withdraw(place: object): void {
    this.idle.delete(place)
  }

  /** The place was given back. */
  gone(place: object): void {
    this.idle.delete(place)
    this.ending.delete(place)
  }

  /** Call when somebody starts to wait. */
  reclaim(): void {
    for (const [place, runner] of this.idle) {
      if (this.ending.size >= this.wanted()) return
      if (!this.helps(place) || !runner.canEnd()) continue
      this.idle.delete(place)
      this.ending.add(place)
      void runner.end().catch((error: unknown) => {
        console.error('[cli-bridge] an idle runner could not be ended to free its executor slot:', error)
        return false
      }).then((ended) => {
        // An ended runner's place is counted until the executor has it back (`gone`).
        if (!ended && this.ending.delete(place)) this.reclaim()
      })
    }
    if (this.again || this.idle.size === 0 || this.ending.size >= this.wanted()) return
    this.again = setTimeout(() => {
      this.again = null
      this.reclaim()
    }, ASK_AGAIN_MS)
    this.again.unref()
  }
}
