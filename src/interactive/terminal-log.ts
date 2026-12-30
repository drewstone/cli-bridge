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
 * answer an old question into the prompt. It also drops control strings (a tmux passthrough, an inline
 * image), which were written for the terminal attached at the time.
 *
 * Frames are cut between whole tokens (terminal-tokens.ts), so a replay never holds part of a sequence.
 */

import { StringDecoder } from 'node:string_decoder'
import type { TerminalOutputEvent } from '@tangle-network/agent-interface'
import { TerminalTokens, type TerminalToken } from './terminal-tokens.js'

/** I1: a frame never exceeds this many characters (the contract bound is 16,384). */
const FRAME_CHARS = 8_192
const WINDOW_BYTES = 4 * 1024 * 1024
/** The first output sets the terminal's modes; it stays when the window rolls. */
const HEAD_BYTES = 64 * 1024
const READER_BACKLOG_BYTES = 16 * 1024 * 1024
export const QUERY_GRACE_MS = 1_000

/**
 * What the Bridge answers when no terminal can: enough that a runner stops waiting. The patterns also
 * find a question inside a passthrough string, where the runner doubled its escape.
 */
const BRIDGE_ANSWERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\x1b\[6n/g, '\x1b[1;1R'],
  [/\x1b\[0?c/g, '\x1b[?62;22c'],
  [/\x1b\[>0?c/g, '\x1b[>0;276;0c'],
]

/** Complete reports from an attached terminal. Exclude ordinary keys, pasted text and mixed packets. */
const REPORTS_ONLY = new RegExp([
  '^(?:\\x1b(?:',
  '\\[(?:\\??\\d+;\\d+R|[?>]\\d+(?:;\\d+)*c|0n|\\?\\d+u|\\??\\d+;[0-4]\\$y)',  // cursor, attributes, device, keyboard, mode
  '|\\](?:4;\\d+|10|11|12);rgb:[\\da-fA-F]{1,4}/[\\da-fA-F]{1,4}/[\\da-fA-F]{1,4}(?:\\x07|\\x1b\\\\)',  // colour
  '))+$',
].join(''), 'u')

export function terminalReportsOnly(data: string): boolean {
  return REPORTS_ONLY.test(data)
}

interface Frame {
  seq: number
  /** What a reader attached at the time received. */
  data: string
  /** What a later reader replays: no queries, no control strings. */
  clean: string
  /** `clean` with the frame's queries in place, for a reader that may still answer them. */
  ask: string
  bytes: number
  /** A query in this frame may still be passed to a terminal. */
  open: boolean
  /** The frame starts inside a sequence too long to hold back. */
  continues: boolean
}

interface Draft { data: string; clean: string; ask: string; plain: boolean; asks: boolean; continues: boolean }

type Listener = (event: TerminalOutputEvent, frame?: Frame) => void

const newDraft = (): Draft => ({ data: '', clean: '', ask: '', plain: true, asks: false, continues: false })

export class TerminalCursorEvicted extends Error {
  constructor(readonly earliest: number, readonly latest: number) {
    super(`terminal cursor is outside the retained window ${earliest}..${latest + 1}`)
  }
}

export class TerminalLog {
  private readonly decoder = new StringDecoder('utf8')
  private readonly tokens = new TerminalTokens()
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
    this.store(this.tokens.push(text))
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows }
    this.emit({ type: 'resize', cols, rows })
  }

  end(exit: { exitCode?: number; exitSignal?: string }): void {
    if (this.exit) return
    this.store([...this.tokens.push(this.decoder.end()), ...this.tokens.flush()])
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
    // A reader that joins inside a sequence too long to hold back skips the rest of it.
    let joined = false
    const listener: Listener = (live, frame) => {
      let event = live
      if (frame && !joined) {
        if (frame.continues && live.type === 'output') event = { ...live, data: frame.clean }
        else joined = true
      }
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

  /** Cut whole tokens into frames. Only plain text and an outgrown sequence are ever split. */
  private store(tokens: TerminalToken[]): void {
    let draft = newDraft()
    const cut = (): void => {
      if (draft.data.length > 0) this.push(draft)
      draft = newDraft()
    }
    const add = (token: TerminalToken, data: string): void => {
      if (draft.data.length === 0) draft.continues = token.kind === 'fragment'
      draft.data += data
      if (token.kind === 'text' || (token.kind === 'sequence' && !token.query)) {
        draft.clean += data
        draft.ask += data
      } else {
        draft.plain = false
        if (token.kind !== 'fragment') {
          draft.ask += data
          draft.asks = true
        }
      }
    }
    for (const token of tokens) {
      if (token.kind === 'sequence' || token.kind === 'string') {
        if (draft.data.length + token.data.length > FRAME_CHARS) cut()
        add(token, token.data)
        continue
      }
      for (let start = 0; start < token.data.length;) {
        let end = Math.min(token.data.length, start + FRAME_CHARS - draft.data.length)
        // Never cut a surrogate pair in two.
        if (end < token.data.length && end > start && token.data.charCodeAt(end - 1) >= 0xd800 && token.data.charCodeAt(end - 1) <= 0xdbff) end -= 1
        if (end === start) {
          cut()
          continue
        }
        add(token, token.data.slice(start, end))
        start = end
      }
    }
    cut()
  }

  private push(draft: Draft): void {
    const attached = this.listeners.size > 0
    const { data } = draft
    const frame: Frame = {
      seq: ++this.latest,
      data,
      clean: draft.plain ? data : draft.clean,
      ask: draft.plain ? data : draft.ask,
      bytes: Buffer.byteLength(data),
      open: draft.asks && !attached,
      continues: draft.continues,
    }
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
    this.emit({ type: 'output', seq: frame.seq, data }, frame)
  }

  /** A frame as a late reader sees it: its queries pass only while nobody has had the chance to answer. */
  private replayed(frame: Frame): string {
    if (frame.open) {
      frame.open = false
      return frame.ask
    }
    return frame.clean
  }

  /** The frames an exact cursor can address: the head only while nothing after it was dropped. */
  private contiguous(): Frame[] {
    const firstTail = this.tail[0]
    const lastHead = this.head[this.head.length - 1]
    if (!firstTail) return this.head
    if (!lastHead || firstTail.seq === lastHead.seq + 1) return [...this.head, ...this.tail]
    return this.tail
  }

  private emit(event: TerminalOutputEvent, frame?: Frame): void {
    for (const listener of [...this.listeners]) listener(event, frame)
  }
}
