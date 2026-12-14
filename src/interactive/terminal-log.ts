/**
 * The retained output of one terminal: numbered frames, a bounded replay window, live readers.
 *
 * A reader with a cursor inside the window gets the exact frames it missed. A reader without one gets
 * the retained output from the start, which brings a fresh terminal to the current screen.
 *
 * Terminal queries (cursor position, device attributes, colours) need care, because whoever answers
 * them types into the runner. A query is answered once, by the first of:
 *   - the terminal of a client attached when the runner asked,
 *   - the terminal of a client that attaches within QUERY_GRACE_MS (the gap between start and attach),
 *   - the Bridge, for the queries a runner blocks on, so a detached runner never hangs.
 * A replay therefore drops every query that already had its chance, or a reattaching terminal would
 * answer an old question into the prompt.
 */

import { StringDecoder } from 'node:string_decoder'
import type { TerminalOutputEvent } from '@tangle-network/agent-interface'

/** I1: a frame never exceeds this many characters (the contract bound is 16,384). */
const FRAME_CHARS = 8_192
const WINDOW_BYTES = 4 * 1024 * 1024
/** The first output sets the terminal's modes; it stays when the window rolls. */
const HEAD_BYTES = 64 * 1024
const READER_BACKLOG_BYTES = 16 * 1024 * 1024
export const QUERY_GRACE_MS = 1_000

const ESC = '\\x1b'
/** Requests a terminal answers by writing to its input. */
const QUERY = new RegExp([
  `${ESC}\\[\\??6n`,                                   // cursor position
  `${ESC}\\[[>=]?0?c`,                                 // device attributes
  `${ESC}\\[\\?u`,                                     // keyboard protocol flags
  `${ESC}\\[>0?q`,                                     // terminal name and version
  `${ESC}\\[\\??\\d+\\$p`,                             // mode report
  `${ESC}\\[\\?996n`,                                  // colour scheme
  `${ESC}\\[1[468]t`,                                  // window size reports
  `${ESC}\\](?:4;\\d+|1[0-9]);\\?(?:\\x07|${ESC}\\\\)`, // colours
  `${ESC}P[+$]q[^\\x1b]*${ESC}\\\\`,                   // capabilities and settings
].join('|'), 'g')

/** What the Bridge answers when no terminal can: enough that a runner stops waiting. */
const BRIDGE_ANSWERS: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`${ESC}\\[6n`, 'g'), '\x1b[1;1R'],
  [new RegExp(`${ESC}\\[0?c`, 'g'), '\x1b[?62;22c'],
  [new RegExp(`${ESC}\\[>0?c`, 'g'), '\x1b[>0;276;0c'],
]

interface Frame {
  seq: number
  data: string
  bytes: number
  /** A query in this frame may still be passed to a terminal. */
  open: boolean
}

type Listener = (event: TerminalOutputEvent) => void

export class TerminalCursorEvicted extends Error {
  constructor(readonly earliest: number, readonly latest: number) {
    super(`terminal cursor is outside the retained window ${earliest}..${latest + 1}`)
  }
}

export class TerminalLog {
  private readonly decoder = new StringDecoder('utf8')
  private readonly head: Frame[] = []
  private readonly tail: Frame[] = []
  private headBytes = 0
  private tailBytes = 0
  private latest = 0
  private exit: Extract<TerminalOutputEvent, { type: 'exit' }> | undefined
  private readonly listeners = new Set<Listener>()
  private readonly timers = new Set<NodeJS.Timeout>()
  /** When the terminal last wrote; the observer reads quiet as "waiting". */
  lastOutputAt = Date.now()

  constructor(
    private size: { cols: number; rows: number },
    /** Type an answer into the runner. */
    private readonly answer: (data: string) => void,
  ) {}

  get dimensions(): { cols: number; rows: number } { return { ...this.size } }
  get readers(): number { return this.listeners.size }

  cursors(): { earliest: number; latest: number } {
    const first = this.contiguous()[0]
    return { earliest: first?.seq ?? this.latest + 1, latest: this.latest }
  }

  append(chunk: Buffer): void {
    const text = this.decoder.write(chunk)
    if (text.length === 0) return
    this.lastOutputAt = Date.now()
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + FRAME_CHARS)
      // Never cut a surrogate pair in two.
      if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end -= 1
      this.push(text.slice(start, end))
      start = end
    }
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows }
    this.emit({ type: 'resize', cols, rows })
  }

  end(exit: { exitCode?: number; exitSignal?: string }): void {
    if (this.exit) return
    const rest = this.decoder.end()
    if (rest.length > 0) this.push(rest)
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    this.exit = { type: 'exit', ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
      ...(exit.exitSignal === undefined ? {} : { exitSignal: exit.exitSignal }) }
    this.emit(this.exit)
  }

  /** Refuse a cursor this log can no longer serve exactly. */
  assertCursor(since: number | undefined): void {
    if (since === undefined) return
    const { earliest, latest } = this.cursors()
    if (since < earliest || since > latest + 1) throw new TerminalCursorEvicted(earliest, latest)
  }

  /**
   * `ready`, then frames from `since` (inclusive) or the whole retained output when `since` is absent,
   * then live frames until the terminal exits or the reader aborts.
   */
  async *read(since: number | undefined, signal: AbortSignal): AsyncGenerator<TerminalOutputEvent> {
    this.assertCursor(since)
    const queue: TerminalOutputEvent[] = []
    let queued = 0
    let wake: (() => void) | undefined
    const listener: Listener = (event) => {
      queue.push(event)
      if (event.type === 'output') queued += event.data.length
      wake?.()
    }
    yield { type: 'ready', ...this.size }
    // Backlog and subscription happen in one synchronous step, so no frame falls between them.
    if (since === undefined) {
      for (const frame of [...this.head, ...this.tail]) queue.push({ type: 'output', seq: frame.seq, data: this.replayed(frame) })
    } else if (since < this.cursors().earliest) {
      // The window rolled past the cursor while this reader was connecting.
      yield { type: 'error', message: 'terminal cursor left the retained window; reconnect without a cursor' }
      return
    } else {
      for (const frame of this.contiguous()) if (frame.seq >= since) queue.push({ type: 'output', seq: frame.seq, data: this.replayed(frame) })
    }
    if (this.exit) queue.push(this.exit)
    else this.listeners.add(listener)
    const abort = (): void => wake?.()
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!signal.aborted) {
        const event = queue.shift()
        if (!event) {
          await new Promise<void>((resolve) => { wake = resolve })
          wake = undefined
          continue
        }
        if (event.type === 'output') queued -= event.data.length
        yield event
        if (event.type === 'exit') return
        if (queued > READER_BACKLOG_BYTES) {
          yield { type: 'error', message: 'terminal reader fell too far behind; reconnect from the last frame received' }
          return
        }
      }
    } finally {
      signal.removeEventListener('abort', abort)
      this.listeners.delete(listener)
    }
  }

  private push(data: string): void {
    const attached = this.listeners.size > 0
    const asks = QUERY.test(data)
    QUERY.lastIndex = 0
    const frame: Frame = { seq: ++this.latest, data, bytes: Buffer.byteLength(data), open: asks && !attached }
    if (this.tail.length === 0 && this.headBytes < HEAD_BYTES) {
      this.head.push(frame)
      this.headBytes += frame.bytes
    } else {
      this.tail.push(frame)
      this.tailBytes += frame.bytes
      while (this.tailBytes > WINDOW_BYTES && this.tail.length > 1) this.tailBytes -= this.tail.shift()!.bytes
    }
    if (frame.open) {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        if (!frame.open) return
        frame.open = false
        for (const [pattern, reply] of BRIDGE_ANSWERS) {
          for (let count = frame.data.match(pattern)?.length ?? 0; count > 0; count -= 1) this.answer(reply)
        }
      }, QUERY_GRACE_MS)
      timer.unref()
      this.timers.add(timer)
    }
    this.emit({ type: 'output', seq: frame.seq, data })
  }

  /** A frame as a late reader sees it: its queries pass only while nobody has had the chance to answer. */
  private replayed(frame: Frame): string {
    if (frame.open) {
      frame.open = false
      return frame.data
    }
    return frame.data.replace(QUERY, '')
  }

  /** The frames an exact cursor can address: the head only while nothing after it was dropped. */
  private contiguous(): Frame[] {
    const firstTail = this.tail[0]
    const lastHead = this.head[this.head.length - 1]
    if (!firstTail) return this.head
    if (!lastHead || firstTail.seq === lastHead.seq + 1) return [...this.head, ...this.tail]
    return this.tail
  }

  private emit(event: TerminalOutputEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
}
