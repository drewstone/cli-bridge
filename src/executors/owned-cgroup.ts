/**
 * A cgroup the bridge creates for one host command.
 *
 * A process group does not hold a tool that called setsid. Membership in this
 * cgroup is inherited across fork and survives setsid, so cancel can kill the
 * whole tool tree by writing cgroup.kill instead of guessing process groups.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'

export interface OwnedCgroup {
  readonly name: string
  readonly directory: string
  adopt(pid: number): void
  kill(): Promise<void>
  populated(): boolean
  remove(): void
}

const OWNED_PREFIX = 'cli-bridge-'

/** Create a child of this process's cgroup v2. The caller adopts the command pid into it. */
export function createOwnedCgroup(): OwnedCgroup {
  if (process.platform !== 'linux') {
    throw new Error('an owned cgroup requires a linux cgroup v2 hierarchy')
  }
  const parent = parentCgroupDirectory()
  const name = `${OWNED_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`
  const directory = `${parent}/${name}`
  mkdirSync(directory)
  return {
    name,
    directory,
    adopt(pid: number): void {
      writeFileSync(`${directory}/cgroup.procs`, `${pid}\n`)
      const recorded = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
      if (!recorded.includes(name)) {
        throw new Error(`pid ${pid} did not enter owned cgroup ${name}`)
      }
    },
    async kill(): Promise<void> {
      try {
        await writeFile(`${directory}/cgroup.kill`, '1')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (scopePopulated(directory)) killListedMembers(directory)
      }
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        if (!scopePopulated(directory)) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      const left = readMembers(directory)
      throw new Error(`owned cgroup ${name} still has tasks 5s after cgroup.kill: ${left || 'unknown'}`)
    },
    populated(): boolean {
      return scopePopulated(directory)
    },
    remove(): void {
      removeEmpty(directory)
    },
  }
}

/** Remove an empty cgroup and the empty ones below it, deepest first: the kernel refuses one that still has children. */
function removeEmpty(directory: string): void {
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) removeEmpty(`${directory}/${entry.name}`)
    }
    rmdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function parentCgroupDirectory(): string {
  const text = readFileSync('/proc/self/cgroup', 'utf8')
  const line = text.split('\n').find((row) => row.startsWith('0::'))
  if (line === undefined) throw new Error('this process has no cgroup v2 hierarchy')
  const relative = line.slice('0::'.length)
  if (!relative.startsWith('/')) throw new Error(`unexpected cgroup path ${relative}`)
  return relative === '/' ? '/sys/fs/cgroup' : `/sys/fs/cgroup${relative}`
}

/** Whether a cgroup still holds a task. A removed one holds none; any other failed read is no answer and throws. */
export function scopePopulated(directory: string): boolean {
  try {
    return /^populated 1$/mu.test(readFileSync(`${directory}/cgroup.events`, 'utf8'))
  } catch (error) {
    // ENODEV: it was removed between the open and the read.
    if (['ENOENT', 'ENODEV'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

function readMembers(directory: string): string {
  try {
    return readFileSync(`${directory}/cgroup.procs`, 'utf8').trim()
  } catch {
    return ''
  }
}

function killListedMembers(directory: string): void {
  for (const member of readMembers(directory).split('\n')) {
    if (!/^\d+$/u.test(member)) continue
    try {
      process.kill(Number(member), 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}
