/**
 * The one place a test starts a real agent program: a box (bwrap) with 127.0.0.1 and no other network, an empty home, no
 * variable of the caller, and no file of the machine but system programs, public certificates, Node, this checkout's code
 * and its packages. `closedNetwork` runs the calling test file in it, so the test's stand-in for a model service is all
 * the program can reach. A box that does not open or close fails the file. macOS and Windows have no such box: there the
 * file says NOT RUN, and vitest.config.ts counts those files.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

/** Whether this process runs in the box. A test that starts a real agent program runs only then. */
export const inBox = process.env.CLI_BRIDGE_CLOSED_NETWORK === '1'
/** Where the installed packages lie, when pnpm keeps them outside this checkout: its shared store's `links/`. */
export const packageTree = (path: string): string[] => [/^(.*?\/(?:links|node_modules))\//u.exec(realpathSync(path))?.[1]].filter((tree) => tree !== undefined)

/** Whether the kernel has no route to `address`. A UDP `connect` looks the route up and sends nothing. */
const unreachable = (type: 'udp4' | 'udp6', address: string) => new Promise<boolean>((resolve) => {
  const socket = createSocket(type)
  // Any other error proves nothing, and counts as a way out.
  const answer = (error?: NodeJS.ErrnoException) => resolve(['ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error?.code ?? ''))
  socket.on('error', answer).connect(443, address, (error?: Error) => { socket.close(); answer(error) })
})

/** Every variable the box has. */
const BOX_ENV: Record<string, string> = {
  CLI_BRIDGE_CLOSED_NETWORK: '1', HOME: '/tmp/home', TMPDIR: '/tmp', LANG: 'C.UTF-8', NO_COLOR: '1', PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  PI_OFFLINE: '1', PI_TELEMETRY: '0', // no catalog refresh, version check, download or install report is even tried
  CLI_BRIDGE_REQUIRE_REAL_PI: '1', CLI_BRIDGE_REQUIRE_LANDLOCK: '1', // a missing jail fails too
  XDG_DATA_HOME: '/tmp/vitest', // Vitest keeps a token of its own there, or else in the home
}
/** The variables a process of the box started with. The first is bwrap itself, the second the test runner: a test process has the runner's additions. */
const startedWith = (pid: number) => readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((line) => line.split('=')[0]!)
const writable = (path: string) => { try { accessSync(path, constants.W_OK); return true } catch { return false } }

// The box is tried, not believed: a test file that finds one of these does not load, and fails.
if (inBox) {
  const wrong = [
    ...await unreachable('udp4', '1.1.1.1') && await unreachable('udp6', '2606:4700:4700::1111') ? [] : ['a way out of the network'],
    ...readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map((line) => line.split(':')[0]!.trim()).filter((name) => name && name !== 'lo')
      .map((name) => `the network device ${name}`),
    ...readdirSync(homedir()).map((name) => `${name} in the home`),
    ...['.codex', '.claude', '.pi', '.ssh', '.config'].map((name) => join(userInfo().homedir, name)).filter(existsSync),
    ...[...startedWith(1), ...startedWith(2)].filter((name) => name !== 'PWD' && !(name in BOX_ENV)).map((name) => `the variable ${name}`),
    ...[root, join(root, 'node_modules'), join(root, 'src'), join(root, 'tests')].filter(writable).map((path) => `${path} open for writing`),
    ...(process.env.PATH ?? '').split(delimiter).flatMap((dir) => ['pi', 'prime-agent'].map((name) => join(dir, name))).filter(existsSync),
  ]
  if (wrong.length) throw new Error(`No agent program starts: the box has ${wrong.join(', ')}.`)
  delete process.env.XDG_DATA_HOME // for Vitest alone: no test and no agent program gets it
}

// Where Vitest and Vite write. All else in node_modules is read-only: its files are links into the machine's package store.
const caches = ['.vite', '.vite-temp', '.vitest-cache'].map((name) => join(root, 'node_modules', name))

const box = () => [
  '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--die-with-parent', '--new-session', '--clearenv',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/tmp/home',
  ...['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ld.so.cache', '/etc/alternatives', '/etc/ssl/certs', '/etc/passwd', '/etc/group']
    .flatMap((path) => ['--ro-bind-try', path, path]),
  '--tmpfs', root,
  ...(process.execPath.startsWith('/nix/store/') ? ['--ro-bind', '/nix/store', '/nix/store'] : []),
  ...[process.execPath, ...packageTree(join(root, 'node_modules/tsx')).filter((path) => !path.startsWith(root)),
    ...['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', 'node_modules'].map((name) => join(root, name))]
    .flatMap((path) => ['--ro-bind', path, path]),
  ...caches.flatMap((path) => ['--tmpfs', path]),
  '--remount-ro', root,
  ...Object.entries(BOX_ENV).flatMap(([name, value]) => ['--setenv', name, value]),
  '--chdir', root,
]

type Register = (name: string, options: { skip: boolean; timeout: number }, run: () => Promise<void>) => unknown

/** Call once in a file that starts an agent program, with its `import.meta.url` and Vitest's `it` or Node's `test`: runs that file in the box. */
export function closedNetwork(url: string, register: Register): void {
  if (inBox) {
    register('cannot change a package from inside the box', { skip: false, timeout: 5_000 }, async () => {
      assert.throws(() => writeFileSync(join(root, 'node_modules', 'written-from-the-box'), ''), { code: 'EROFS' })
    })
    return
  }
  const linux = process.platform === 'linux', file = fileURLToPath(url)
  const command = file.endsWith('.test.ts') ? ['node_modules/vitest/vitest.mjs', 'run', '--reporter=verbose', file] : ['--test', file]
  register(linux ? 'passes in a box without a network' : 'NOT RUN: needs a closed network', { skip: !linux, timeout: 600_000 }, async () => {
    for (const path of caches) mkdirSync(path, { recursive: true })
    console.log(await new Promise<string>((resolve, reject) => {
      execFile('bwrap', [...box(), process.execPath, ...command],
        // bwrap is process 1 of the box and keeps the variables it was started with, for every program in there to read.
        { env: { PATH: process.env.PATH }, maxBuffer: 64 * 1024 * 1024, timeout: 590_000, killSignal: 'SIGKILL' },
        (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve(stdout))
    }))
  })
}
