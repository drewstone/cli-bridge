/**
 * One pseudo-terminal, owned by this process through `pty-host.py`.
 *
 * The helper is a child of the Bridge and the runner is the session leader of the terminal the helper
 * opened. Nothing here is tied to an HTTP connection: a terminal lives until its runner exits or the
 * session is stopped. If the Bridge dies the helper's input closes and the runner gets SIGHUP, as from
 * any closed terminal.
 */

import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const HOST = fileURLToPath(new URL('./pty-host.py', import.meta.url))
const WRITE_RECEIPT_MS = 10_000
// Bound both large pastes and one-byte keypresses while the helper is backpressured.
const MAX_BUFFER_BYTES = 5 * 1024 * 1024
const MAX_BUFFER_WRITES = 4096

export interface PtyExit {
  exitCode?: number
  exitSignal?: string
}

export interface Pty {
  /** Queue bytes in call order. False means no bytes were queued. */
  write(data: string): boolean
  /** True only once the helper has written through these bytes to the PTY master. */
  writeConfirmed(data: string): Promise<boolean>
  resize(cols: number, rows: number): void
  /** Signal the runner's process group. */
  signal(name: 'TERM' | 'KILL' | 'HUP'): void
  readonly exited: Promise<PtyExit>
}

export interface PtyOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  cols: number
  rows: number
  onData(chunk: Buffer): void
}

/** Resolve a command on `pathEnv` to an absolute executable, so a later PATH change cannot pick another binary. */
export function resolveExecutable(command: string, pathEnv: string | undefined): string | null {
  const executable = (path: string): boolean => {
    try { accessSync(path, constants.X_OK); return true } catch { return false }
  }
  if (isAbsolute(command)) return executable(command) ? command : null
  if (command.includes('/')) return null
  for (const directory of (pathEnv ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, command)
    if (executable(candidate)) return candidate
  }
  return null
}

export function spawnPty(options: PtyOptions): Pty {
  const python = resolveExecutable('python3', process.env.PATH)
  if (!python) throw new Error('interactive terminal sessions need python3 on the PATH of the Bridge')
  const child = spawn(python, [HOST, String(options.cols), String(options.rows), '--', options.command, ...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
  })
  const control = child.stdio[3] as Writable
  const status = createInterface({ input: child.stdio[4] as NodeJS.ReadableStream })
  let helperError = ''
  let exit: PtyExit | undefined
  // Manual keystrokes, terminal query answers and prompts all share one ordered byte stream.
  // Only prompts wait for a receipt, and they serialize writes, so one waiter suffices.
  let submitted = 0
  let bufferedWrites = 0
  let open = true
  let canConfirm = true
  let waiter: { through: number; resolve: (ok: boolean) => void } | undefined
  function loseReceipts(): void {
    canConfirm = false
    waiter?.resolve(false)
  }
  function write(data: string): boolean {
    const input = child.stdin!
    const bytes = Buffer.byteLength(data)
    if (!open || !input.writable || bufferedWrites >= MAX_BUFFER_WRITES || input.writableLength + bytes > MAX_BUFFER_BYTES) return false
    if (bytes === 0) return true
    submitted += bytes
    bufferedWrites++
    input.write(data, (error) => {
      bufferedWrites--
      if (error) loseReceipts()
    })
    return true
  }
  child.stdout!.on('data', (chunk: Buffer) => options.onData(chunk))
  child.stderr!.on('data', (chunk: Buffer) => { helperError = (helperError + chunk.toString('utf8')).slice(-2000) })
  status.on('line', (line) => {
    try {
      const parsed = JSON.parse(line) as PtyExit & { written?: number }
      if (typeof parsed.exitCode === 'number' || typeof parsed.exitSignal === 'string') exit = parsed
      else if (waiter && typeof parsed.written === 'number' && Number.isSafeInteger(parsed.written)
        && parsed.written >= waiter.through && parsed.written <= submitted) {
        waiter.resolve(true)
      }
    } catch { /* A malformed line proves neither delivery nor exit. */ }
  })
  status.on('error', loseReceipts)
  status.on('close', loseReceipts)
  // A write after the helper exits must not take the Bridge down.
  child.stdin!.on('error', loseReceipts)
  control.on('error', () => {})

  const exited = new Promise<PtyExit>((resolve) => {
    let spawnError: Error | undefined
    child.once('error', (error) => { spawnError = error })
    // 'close' fires after every pipe drained, so all output precedes the exit.
    child.once('close', (code, signal) => {
      open = false
      loseReceipts()
      if (exit) return resolve(exit)
      const reason = spawnError?.message ?? (helperError.trim() || `terminal helper ended (${signal ?? code})`)
      options.onData(Buffer.from(`\r\ncli-bridge: ${reason}\r\n`))
      resolve(signal ? { exitSignal: signal } : { exitCode: code ?? 1 })
    })
  })

  const send = (message: Record<string, unknown>): void => {
    if (open) control.write(`${JSON.stringify(message)}\n`)
  }
  return {
    write,
    writeConfirmed(data) {
      if (!open || !canConfirm || waiter || !data) return Promise.resolve(false)
      return new Promise<boolean>((resolve) => {
        const complete = (ok: boolean): void => {
          clearTimeout(timer)
          waiter = undefined
          resolve(ok)
        }
        // No later operation may rely on receipts once we have lost track of a write.
        const timer = setTimeout(loseReceipts, WRITE_RECEIPT_MS)
        timer.unref()
        waiter = { through: submitted + Buffer.byteLength(data), resolve: complete }
        try { if (!write(data)) complete(false) } catch { loseReceipts() }
      })
    },
    resize: (cols, rows) => send({ resize: [cols, rows] }),
    signal: (name) => send({ signal: name }),
    exited,
  }
}
