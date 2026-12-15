#!/run/cli-bridge/subreaper /run/cli-bridge/node
// The interpreter marks this process as a Linux subreaper before executing
// Node. Only an interrupted command drains its tree, including setsid jobs.
// A successful shell leaves background servers with the outer jail's PID 1.
import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { killDescendants } from './descendants.mjs'

let interrupted = false
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, async () => {
    if (interrupted) return
    interrupted = true
    const remaining = await killDescendants(process.pid)
    if (remaining.length) throw new Error('The interrupted command still owns running processes')
    process.exit(128 + constants.signals[signal])
  })
}

// Keep the shell in its own process group so it cannot exit on the same
// signal before the supervisor has observed the cancellation.
const shell = '/bin/bash'
const child = spawn(shell, process.argv.slice(2), {
  detached: true, stdio: 'inherit', env: { ...process.env, SHELL: shell },
})
child.once('error', error => { throw error })
child.once('exit', (code, signal) => {
  if (!interrupted) process.exit(code ?? 128 + constants.signals[signal])
})
