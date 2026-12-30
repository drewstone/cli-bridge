// The parent of one host command, on a host where the Bridge cannot make a cgroup for it (parented-command.ts).
// The subreaper helper starts it, so every process that loses its own parent below it becomes its child. A tool in a
// session of its own stays findable that way when the runner that started it is killed, not only while the runner lives.
//
// It ends as the command ended, once it has killed what the command left. On file descriptor 3 it says `start` before
// it starts the command and `gone` when nothing is left. Without that second word something may still run.
//
// usage: runner-parent.mjs <command> [args...]
import { spawn } from 'node:child_process'
import { closeSync, openSync, writeSync } from 'node:fs'
import { constants } from 'node:os'
import { killDescendants } from './descendants.mjs'

const REPORT = 3
const [bin, ...args] = process.argv.slice(2)

const say = (fd, text) => {
  try { writeSync(fd, text) } catch { /* The Bridge is gone and reads no more. */ }
}

// The Bridge signals the group they share, so the command has the signal too. This process stays to clean up after it.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {})

say(REPORT, 'start ')
const runner = spawn(bin, args, { stdio: [0, 1, 2] })
runner.once('error', (error) => {
  // As a shell reports a command it cannot start.
  say(2, `cli-bridge: exec: ${bin}: ${error.code === 'ENOENT' ? 'not found' : error.message}\n`)
  say(REPORT, 'gone')
  process.exit(error.code === 'ENOENT' ? 127 : 126)
})
runner.once('exit', async (code, signal) => {
  const left = await killDescendants(process.pid)
  if (left.length === 0) say(REPORT, 'gone')
  if (signal === null) process.exit(code)
  process.removeAllListeners(signal)
  process.kill(process.pid, signal)
  // Only a signal this process cannot die of leaves it here.
  setTimeout(() => process.exit(128 + constants.signals[signal]), 1_000)
})
if (runner.pid !== undefined) {
  // Only the command holds the pipes from here on, so they end when it does.
  for (const fd of [0, 1, 2]) {
    closeSync(fd)
    openSync('/dev/null', fd === 0 ? 'r' : 'w')
  }
}
