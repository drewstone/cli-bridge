// Also imported inside an isolated shell, with only Node's built-ins available.
import { readdirSync, readFileSync } from 'node:fs'

/** Pids whose parent chain reaches root, not including root. */
export function descendantPids(root) {
  const parents = new Map()
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue
    const pid = Number(name)
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z') continue
      const ppid = Number(fields[1])
      if (Number.isInteger(ppid)) parents.set(pid, ppid)
    } catch {
      // The process exited while its stat was being read.
    }
  }
  const found = []
  const walk = (parent) => {
    for (const [pid, ppid] of parents) {
      if (ppid !== parent) continue
      found.push(pid)
      walk(pid)
    }
  }
  walk(root)
  return found
}

/** SIGKILL every descendant while root is still alive to be their reaper. Returns those that live on. */
export async function killDescendants(root) {
  const deadline = Date.now() + 2_000
  const seen = new Set()
  let empty = 0
  while (Date.now() < deadline && empty < 2) {
    const now = descendantPids(root)
    if (now.length === 0) {
      empty += 1
    } else {
      empty = 0
      for (const pid of now) {
        seen.add(pid)
        try {
          process.kill(pid, 'SIGKILL')
        } catch (error) {
          // Gone already, or another user's, as after sudo: that one is returned as alive, and the rest still ends.
          if (error?.code !== 'ESRCH' && error?.code !== 'EPERM') throw error
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return [...seen].filter((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
      return state !== 'Z'
    } catch {
      return false
    }
  })
}
