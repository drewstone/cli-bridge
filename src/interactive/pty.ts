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
import type { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const HOST = fileURLToPath(new URL('./pty-host.py', import.meta.url))

export interface PtyExit {
  exitCode?: number
  exitSignal?: string
}

export interface Pty {
  /** Bytes for the terminal, in call order. */
  write(data: string): void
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
  const status = child.stdio[4] as NodeJS.ReadableStream
  let helperError = ''
  let statusLine = ''
  child.stdout!.on('data', (chunk: Buffer) => options.onData(chunk))
  child.stderr!.on('data', (chunk: Buffer) => { helperError = (helperError + chunk.toString('utf8')).slice(-2000) })
  status.on('data', (chunk: Buffer) => { statusLine += chunk.toString('utf8') })
  // A write after the helper exits must not take the Bridge down.
  for (const stream of [child.stdin!, control]) stream.on('error', () => {})

  const exited = new Promise<PtyExit>((resolve) => {
    let spawnError: Error | undefined
    child.once('error', (error) => { spawnError = error })
    // 'close' fires after every pipe drained, so all output precedes the exit.
    child.once('close', (code, signal) => {
      try {
        const parsed = JSON.parse(statusLine) as PtyExit
        if (typeof parsed.exitCode === 'number' || typeof parsed.exitSignal === 'string') return resolve(parsed)
      } catch { /* the helper died before it could report */ }
      const reason = spawnError?.message ?? (helperError.trim() || `terminal helper ended (${signal ?? code})`)
      options.onData(Buffer.from(`\r\ncli-bridge: ${reason}\r\n`))
      resolve(signal ? { exitSignal: signal } : { exitCode: code ?? 1 })
    })
  })

  let open = true
  void exited.then(() => { open = false })
  const send = (message: Record<string, unknown>): void => {
    if (open) control.write(`${JSON.stringify(message)}\n`)
  }
  return {
    write: (data) => { if (open) child.stdin!.write(data) },
    resize: (cols, rows) => send({ resize: [cols, rows] }),
    signal: (name) => send({ signal: name }),
    exited,
  }
}
