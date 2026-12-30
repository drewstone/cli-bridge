/**
 * Claude Code's own command list, read from the runner.
 *
 * Claude Code answers an `initialize` control request with every command it would offer in its own prompt:
 * built-ins, the user's and the project's command files, skills and plugin commands. It answers before any turn
 * and without a model call (measured on 2.1.346: 175 ms from spawn), so a short-lived process is enough.
 */
import type { ChildProcess } from 'node:child_process'
import { BackendError, type NativeRunnerCommand } from './types.js'

const SOURCES = new Set(['user', 'project', 'plugin', 'local', 'managed'])

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** The `commands` of an `initialize` answer. Claude ends a description with where the command came from. */
export function claudeCommands(response: unknown): NativeRunnerCommand[] {
  const listed = record(response)?.commands
  const commands: NativeRunnerCommand[] = []
  for (const item of Array.isArray(listed) ? listed : []) {
    const command = record(item)
    const name = typeof command?.name === 'string' ? command.name : ''
    // Names Claude keeps for itself start with two underscores.
    if (!command || !/^[\w:.-]{1,128}$/u.test(name) || name.startsWith('__')) continue
    const ending = typeof command.descriptionEnding === 'string' ? command.descriptionEnding : ''
    const full = typeof command.description === 'string' ? command.description : ''
    const description = (ending && full.endsWith(ending) ? full.slice(0, -ending.length) : full).trim()
    const origin = /^\s*\(([a-z]+)[):]/u.exec(ending)?.[1]
    const source = command.builtin === true ? 'builtin' : origin && SOURCES.has(origin) ? origin : undefined
    const aliases = Array.isArray(command.aliases) ? command.aliases.filter((alias): alias is string => typeof alias === 'string') : []
    commands.push({
      name,
      ...(description ? { description: description.slice(0, 1024) } : {}),
      ...(typeof command.argumentHint === 'string' && command.argumentHint ? { argumentHint: command.argumentHint.slice(0, 256) } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(source ? { source: source as NativeRunnerCommand['source'] } : {}),
    })
  }
  return commands
}

/** Ask a freshly started Claude process for its commands. The caller owns the process and ends it afterwards. */
export function readClaudeCommands(child: ChildProcess, timeoutMs: number): Promise<NativeRunnerCommand[]> {
  const id = 'cli-bridge-commands'
  return new Promise((resolve, reject) => {
    let buffer = ''
    const fail = (message: string): void => { clearTimeout(timer); reject(new BackendError(message, 'upstream')) }
    const timer = setTimeout(() => fail(`claude did not list its commands within ${timeoutMs}ms`), timeoutMs)
    timer.unref?.()
    child.once('error', (error) => fail(`claude could not start to list its commands: ${error.message}`))
    child.once('close', () => fail('claude exited before listing its commands'))
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let message: Record<string, unknown> | null = null
        try { message = record(JSON.parse(line)) } catch { continue }
        const response = message?.type === 'control_response' ? record(message.response) : null
        if (response?.request_id !== id) continue
        clearTimeout(timer)
        if (response.subtype !== 'success') return reject(new BackendError('claude refused to list its commands', 'upstream'))
        return resolve(claudeCommands(response.response))
      }
    })
    child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'initialize' } })}\n`)
  })
}
