import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { hostRequestJail } from '../src/jail/host-request.js'
import { LinuxBwrapJail, LinuxLandlockJail } from '../src/jail/index.js'

describe.each([new LinuxBwrapJail(), new LinuxLandlockJail()])('$name Git repository grants', (jail) => {
  it.skipIf(!jail.isAvailable())('both profiles can fetch but only the admitted writer can publish a branch', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'profile-git-')))
    const remote = join(root, 'target.git')
    try {
      execFileSync('git', ['clone', '--quiet', '--bare', '--depth', '1', '--no-local', '.', remote])
      const head = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      for (const role of ['planner', 'builder']) {
        const cwd = join(root, role)
        await mkdir(cwd)
        const spec = hostRequestJail({ model: 'test', messages: [], cwd, agent_profile: { tags: [role] } }, 'git', {
          BRIDGE_JAIL_HOST_EGRESS_ENFORCED: '1', BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_RW_PATHS: remote, BRIDGE_JAIL_RW_PROFILE_TAG: 'builder',
        })
        if (!spec) throw new Error('Missing enforced host jail')
        const git = async (...args: string[]) => {
          const launch = await jail.wrap('git', args, spec)
          try { return spawnSync(launch.bin, launch.args, { cwd, env: { ...process.env, ...launch.env }, encoding: 'utf8' }) }
          finally { await launch.cleanup?.() }
        }
        const cloned = await git('clone', '--quiet', '--no-local', '--no-checkout', remote, 'work')
        expect(cloned.status, cloned.stderr).toBe(0)
        const read = await git('-C', 'work', 'rev-parse', 'HEAD')
        expect(read.stdout.trim()).toBe(head)
        const published = await git('-C', 'work', 'push', 'origin', 'HEAD:refs/heads/approved')
        const refs = execFileSync('git', ['--git-dir', remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/approved'], { encoding: 'utf8' }).trim()
        if (role === 'planner') {
          expect(published.status).not.toBe(0)
          expect(refs).toBe('')
        } else {
          expect(published.status, published.stderr).toBe(0)
          expect(refs).toBe(head)
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
