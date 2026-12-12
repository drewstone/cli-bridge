import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PiBackend } from '../src/backends/pi.js'
import type { ChatRequest } from '../src/backends/types.js'
import { hostRequestJail } from '../src/jail/host-request.js'
import { LinuxBwrapJail, LinuxLandlockJail } from '../src/jail/index.js'

describe.each([new LinuxBwrapJail(), new LinuxLandlockJail()])('$name Git repository grants', (jail) => {
  it.skipIf(!jail.isAvailable()).each(['host', 'pi'])('%s profiles can fetch but only the admitted writer can publish a branch', async (entrypoint) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'profile-git-')))
    const remote = join(root, 'target.git')
    try {
      execFileSync('git', ['clone', '--quiet', '--bare', '--depth', '1', '--no-local', '.', remote])
      const head = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      for (const role of ['planner', 'builder']) {
        const cwd = join(root, role)
        await mkdir(cwd)
        const req: ChatRequest = { model: 'pi', messages: [], cwd, agent_profile: { tags: [role] } }
        const env = {
          BRIDGE_JAIL_HOST_EGRESS_ENFORCED: '1', BRIDGE_JAIL_MODE: 'fs-jail', BRIDGE_JAIL_BACKEND: jail.name,
          BRIDGE_JAIL_RW_PATHS: remote, BRIDGE_JAIL_RW_PROFILE_TAG: 'builder',
        }
        if (entrypoint === 'pi') {
          // Resolve the real retained session's jail; omitting the provider stops here before inference.
          const pi = new PiBackend({ bin: 'pi', timeoutMs: 5_000, jailEnv: env })
          await expect(pi.startNativeSession(req, null)).rejects.toThrow('requires an explicit pi/<provider>/<model>')
        }
        const spec = entrypoint === 'pi' ? req.jailSpec : hostRequestJail(req, 'git', env)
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
        const commit = await git('-C', 'work', '-c', 'user.name=Contributor', '-c', 'user.email=dev@example.invalid',
          'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Submit candidate')
        expect(commit.status, commit.stderr).toBe(0)
        const candidate = commit.stdout.trim()
        expect(candidate).not.toBe(head)
        const published = await git('-C', 'work', 'push', 'origin', candidate + ':refs/heads/approved')
        const refs = execFileSync('git', ['--git-dir', remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/approved'], { encoding: 'utf8' }).trim()
        if (role === 'planner') {
          expect(published.status).not.toBe(0)
          expect(refs).toBe('')
        } else {
          expect(published.status, published.stderr).toBe(0)
          expect(refs).toBe(candidate)
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
