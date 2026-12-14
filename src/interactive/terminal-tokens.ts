/**
 * Splits a terminal's output into whole tokens, so nothing after it cuts an escape sequence in two.
 *
 * A replay leaves some of a terminal's output out: questions the terminal already answered, and strings
 * meant for a terminal that is no longer there. Leaving out part of a sequence breaks the one around it.
 * A runner that believes it runs under tmux wraps its questions in a passthrough string; removing the
 * question and keeping the wrapper leaves that string open, and the next terminal swallows the screen.
 * So the unit is the token: a replay keeps a token or drops it, never a piece of one.
 */

export type TerminalToken =
  | { kind: 'text'; data: string }
  /** One escape sequence. `query` when a terminal answers it by typing into the runner. */
  | { kind: 'sequence'; data: string; query: boolean }
  /** One device-control, application, privacy or start-of-string sequence. A tmux passthrough is one. */
  | { kind: 'string'; data: string }
  /** Part of a sequence too long to hold back. It reaches attached readers and stays out of replays. */
  | { kind: 'fragment'; data: string }

const ESC = '\x1b'
const BEL = '\x07'
const CAN = '\x18'
const SUB = '\x1a'
/** A sequence is held back until it is whole, up to this many characters. */
const SEQUENCE_MAX = 4_096
const CONTROL_MAX = 256
const TMUX_PASSTHROUGH = `${ESC}Ptmux;`

/** Status, cursor, attribute, keyboard, version, mode, window, graphics and parameter reports. */
const CONTROL_QUERY = /^\x1b\[(?:\??\d*(?:;\d+)*n|[>=]?[\d;]*c|\?u|>[\d;]*q|\??[\d;]+\$p|(?:1[1345689]|2[01])(?:;\d+)*t|\?[\d;]+S|\d*x|\?[\d;]*m)$/
/** Colour and clipboard reads, notification support, and the iTerm2 reports. */
const SYSTEM_QUERY = new RegExp([
  '^\\x1b\\](?:',
  '\\d+;(?:[^\\x07\\x1b]*;)?\\?',                                    // a colour or the clipboard
  '|99;[^;\\x07\\x1b]*p=\\?[^\\x07\\x1b]*',                            // notification support
  '|1337;(?:Capabilities|ReportCellSize|ReportVariable=[^\\x07\\x1b]*)', // iTerm2 reports
  ')(?:\\x07|\\x1b\\\\)$',
].join(''))

type State = 'ground' | 'escape' | 'intermediate' | 'control' | 'system' | 'systemEscape' | 'string' | 'stringEscape' | 'long' | 'longEscape'

export class TerminalTokens {
  private state: State = 'ground'
  private pending = ''
  /** The long sequence in progress ends at a bell (a system command does; a control string does not). */
  private longEndsAtBell = false
  /** The long sequence in progress is a tmux passthrough, where a doubled escape is a literal one. */
  private longIsPassthrough = false

  /** The whole tokens this text completes. An unfinished sequence waits for the next call. */
  push(input: string): TerminalToken[] {
    const out: TerminalToken[] = []
    let text = ''
    let fragment = ''
    const emitText = (): void => {
      if (text.length > 0) out.push({ kind: 'text', data: text })
      text = ''
    }
    const emitFragment = (): void => {
      if (fragment.length > 0) out.push({ kind: 'fragment', data: fragment })
      fragment = ''
    }
    const sequence = (query = false): void => {
      out.push({ kind: 'sequence', data: this.pending, query })
      this.pending = ''
      this.state = 'ground'
    }
    const string = (): void => {
      out.push({ kind: 'string', data: this.pending })
      this.pending = ''
      this.state = 'ground'
    }
    /** An escape inside a sequence ends it and starts the next one. */
    const restart = (): void => {
      this.pending = ESC
      this.state = 'escape'
    }
    const outgrown = (): void => {
      this.longEndsAtBell = this.state === 'system'
      this.longIsPassthrough = this.pending.startsWith(TMUX_PASSTHROUGH)
      fragment = this.pending
      this.pending = ''
      this.state = 'long'
    }

    for (let index = 0; index < input.length; index += 1) {
      const char = input[index]!
      switch (this.state) {
        case 'ground':
          if (char === ESC) {
            emitText()
            restart()
          } else text += char
          break
        case 'escape':
          if (char === '[') {
            this.pending += char
            this.state = 'control'
          } else if (char === ']') {
            this.pending += char
            this.state = 'system'
          } else if (char === 'P' || char === '_' || char === '^' || char === 'X') {
            this.pending += char
            this.state = 'string'
          } else if (char === ESC) {
            sequence()
            restart()
          } else if (char >= ' ' && char <= '/') {
            this.pending += char
            this.state = 'intermediate'
          } else {
            this.pending += char
            sequence()
          }
          break
        case 'intermediate':
          if (char === ESC) {
            sequence()
            restart()
          } else {
            this.pending += char
            if (char < ' ' || char > '/' || this.pending.length > CONTROL_MAX) sequence()
          }
          break
        case 'control':
          if (char === ESC) {
            sequence()
            restart()
          } else {
            this.pending += char
            if (char >= '@' && char <= '~') sequence(CONTROL_QUERY.test(this.pending))
            else if (char === CAN || char === SUB || this.pending.length > CONTROL_MAX) sequence()
          }
          break
        case 'system':
          if (char === ESC) this.state = 'systemEscape'
          else {
            this.pending += char
            if (char === BEL) sequence(SYSTEM_QUERY.test(this.pending))
            else if (char === CAN || char === SUB) sequence()
            else if (this.pending.length > SEQUENCE_MAX) outgrown()
          }
          break
        case 'systemEscape':
          if (char === '\\') {
            this.pending += ESC + char
            sequence(SYSTEM_QUERY.test(this.pending))
          } else {
            sequence()
            restart()
            index -= 1
          }
          break
        case 'string':
          if (char === ESC) this.state = 'stringEscape'
          else {
            this.pending += char
            if (char === CAN || char === SUB) string()
            else if (this.pending.length > SEQUENCE_MAX) outgrown()
          }
          break
        case 'stringEscape':
          if (char === '\\') {
            this.pending += ESC + char
            string()
          } else if (char === ESC && this.pending.startsWith(TMUX_PASSTHROUGH)) {
            this.pending += ESC + ESC
            this.state = 'string'
            if (this.pending.length > SEQUENCE_MAX) outgrown()
          } else {
            string()
            restart()
            index -= 1
          }
          break
        case 'long':
          if (char === ESC) this.state = 'longEscape'
          else {
            fragment += char
            if (char === CAN || char === SUB || (char === BEL && this.longEndsAtBell)) {
              emitFragment()
              this.state = 'ground'
            }
          }
          break
        case 'longEscape':
          if (char === '\\') {
            fragment += ESC + char
            emitFragment()
            this.state = 'ground'
          } else if (char === ESC && this.longIsPassthrough) {
            fragment += ESC + ESC
            this.state = 'long'
          } else {
            emitFragment()
            restart()
            index -= 1
          }
          break
      }
    }
    emitText()
    emitFragment()
    return out
  }

  /** What was still waiting when the terminal closed. */
  flush(): TerminalToken[] {
    const rest = this.state === 'systemEscape' || this.state === 'stringEscape' || this.state === 'longEscape' ? this.pending + ESC : this.pending
    this.pending = ''
    this.state = 'ground'
    return rest.length > 0 ? [{ kind: 'text', data: rest }] : []
  }
}
