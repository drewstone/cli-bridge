/** Operator jail floor wins over a weaker request. `off` returns null. The writable root stays inside `<cwd>/.agent-home`. */

import { configuredJailBackend, hostEnforcesJailEgress, outerProxyEnforcesJailEgress } from '../config.js'
import { homedir } from 'node:os'
import { isAbsolute, resolve, sep } from 'node:path'
import { canonicalizeJailPath, isWithin, resolveJailRoot } from './types.js'
import type { JailSpec } from './types.js'
import { JAIL_NETWORK_RANK, type JailNetwork } from './egress.js'

export type JailMode = 'off' | 'write-jail' | 'fs-jail'

export interface ResolveJailSpecInput {
  /** Per-request mode from `execution.jail.mode`. Overrides the env default. */
  execMode?: string
  /** Per-request writable root from `execution.jail.root`. Overrides the env default. */
  execRoot?: string
  /** Per-request egress from `execution.jail.network`. Defaults to, and is capped by, `BRIDGE_JAIL_NETWORK`. */
  execNetwork?: string
  /** Tags on the effective profile of this admitted request. */
  profileTags?: readonly string[]
  /** Working directory the CLI runs in; the containment base for the jail root. */
  cwd: string
  /** Env to read `BRIDGE_JAIL_MODE` / `BRIDGE_JAIL_ROOT` / `WORKER_FS_JAIL` defaults from. */
  env?: NodeJS.ProcessEnv
}

/** Default writable root, relative to `cwd`, when a jail is on and no root is given. */
export const DEFAULT_JAIL_ROOT = '.agent-home'

/** Extra bind lists. A relative path, `/`, `/home`, or the operator home is refused. */
export const JAIL_RO_PATHS_ENV = 'BRIDGE_JAIL_RO_PATHS'
export const JAIL_RW_PATHS_ENV = 'BRIDGE_JAIL_RW_PATHS'

/** Unique absolute paths. A subdirectory of the operator home is allowed; the home itself is not. */
export function parseJailPathList(value: string | undefined, name: string, home: string = homedir()): string[] {
  const out: string[] = []
  for (const raw of (value ?? '').split(/[,:]/u)) {
    const p = raw.trim()
    if (!p) continue
    if (!isAbsolute(p)) throw new Error(`${name}: "${p}" is not an absolute path`)
    const norm = canonicalizeJailPath(p)
    if (norm === sep || norm === resolve('/home') || isWithin(norm, canonicalizeJailPath(home))) {
      throw new Error(`${name}: "${p}" would re-open the home tree the fs-jail exists to hide`)
    }
    if (!out.includes(norm)) out.push(norm)
  }
  return out
}

/** The operator floor: `BRIDGE_JAIL_MODE`, raised to fs-jail by `WORKER_FS_JAIL=1`. */
export function jailFloor(env: NodeJS.ProcessEnv = process.env): JailMode {
  return maxMode(normalizeMode(env.BRIDGE_JAIL_MODE), isTruthy(env.WORKER_FS_JAIL) ? 'fs-jail' : 'off')
}

/** Higher rank is stricter. A request may only raise confinement. */
const MODE_RANK: Record<JailMode, number> = { off: 0, 'write-jail': 1, 'fs-jail': 2 }

export function resolveJailSpec(input: ResolveJailSpecInput): JailSpec | null {
  const env = input.env ?? process.env
  const floor = jailFloor(env)
  const mode = maxMode(floor, normalizeMode(input.execMode))
  const writableProfileTag = env.BRIDGE_JAIL_RW_PROFILE_TAG?.trim()
  if (writableProfileTag && mode !== 'fs-jail') throw new Error('BRIDGE_JAIL_RW_PROFILE_TAG requires fs-jail')
  if (mode === 'off') return null

  const projectDir = canonicalizeJailPath(input.cwd)
  const scratchBase = resolveJailRoot(DEFAULT_JAIL_ROOT, projectDir)
  const requested = input.execRoot ?? env.BRIDGE_JAIL_ROOT ?? DEFAULT_JAIL_ROOT
  let root: string
  try {
    const candidate = resolveJailRoot(requested, projectDir)
    root = isWithin(scratchBase, candidate) ? candidate : resolveJailRoot(DEFAULT_JAIL_ROOT, projectDir)
  } catch {
    root = resolveJailRoot(DEFAULT_JAIL_ROOT, projectDir)
  }
  const readable = mode === 'fs-jail' ? parseJailPathList(env[JAIL_RO_PATHS_ENV], JAIL_RO_PATHS_ENV) : []
  const writable = parseJailPathList(env[JAIL_RW_PATHS_ENV], JAIL_RW_PATHS_ENV)
  for (const p of [...readable, ...writable]) {
    if (isWithin(p, projectDir)) {
      throw new Error(`jail bind ${p} is the working directory or an ancestor of it — refusing to re-open sibling run scratch dirs`)
    }
  }
  const canWriteExtras = !writableProfileTag || input.profileTags?.includes(writableProfileTag) === true
  const readOnly = canWriteExtras ? readable : [...new Set([...readable, ...writable])]
  return {
    root,
    projectDir,
    hostEgressEnforced: hostEnforcesJailEgress(env),
    outerProxyEnforced: outerProxyEnforcesJailEgress(env),
    backend: configuredJailBackend(env),
    fallback: env.BRIDGE_JAIL_FALLBACK === 'warn' ? 'warn' : 'deny',
    ...egressFields(jailNetwork(input.execNetwork, env), env),
    ...(mode === 'fs-jail' ? { readConfine: true } : {}),
    ...(readOnly.length ? { extraReadablePaths: readOnly } : {}),
    ...(canWriteExtras && writable.length ? { extraWritablePaths: writable } : {}),
    ...(writableProfileTag ? { requireEnforcement: true } : {}),
  }
}

/**
 * `BRIDGE_JAIL_NETWORK` is the operator default and ceiling: a request may
 * narrow it, never widen it. Unset: default none, ceiling router, so only an
 * operator opts spawns into vendor hosts and proxySecrets.
 */
export function jailNetwork(requested: string | undefined, env: NodeJS.ProcessEnv): JailNetwork {
  const operator = parseJailNetwork(env.BRIDGE_JAIL_NETWORK, 'BRIDGE_JAIL_NETWORK')
  const ask = parseJailNetwork(requested, 'jail network') ?? operator ?? 'none'
  const ceiling = operator ?? 'router'
  return JAIL_NETWORK_RANK[ask] <= JAIL_NETWORK_RANK[ceiling] ? ask : ceiling
}

export function parseJailNetwork(value: string | undefined, name: string): JailNetwork | undefined {
  const network = (value ?? '').trim()
  if (network === '') return undefined
  if (Object.hasOwn(JAIL_NETWORK_RANK, network)) return network as JailNetwork
  throw new Error(`invalid ${name}: ${network} — expected none|router|relay`)
}

const RELAY_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/u

/**
 * Hostnames from `BRIDGE_JAIL_RELAY_ALLOW`. The delivery list's owner is factory
 * `graphs/delivery.graph.yaml`'s egress anchor (de5cc83a), including
 * release-assets.githubusercontent.com. This process cannot read that file.
 */
export function parseRelayAllow(value: string | undefined): string[] {
  const out: string[] = []
  for (const raw of (value ?? '').split(',')) {
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed) continue
    const host = trimmed.endsWith(':443') ? trimmed.slice(0, -4) : trimmed
    if (!RELAY_HOST.test(host) || /^\d+(?:\.\d+){3}$/u.test(host)) {
      throw new Error(`BRIDGE_JAIL_RELAY_ALLOW: "${raw.trim()}" is not a DNS hostname`)
    }
    if (!out.includes(host)) out.push(host)
  }
  return out
}

function egressFields(network: JailNetwork, env: NodeJS.ProcessEnv): Pick<JailSpec, 'network' | 'ironProxyBin' | 'proxySecretCommand' | 'passThroughHosts'> {
  const bin = env.BRIDGE_IRON_PROXY_BIN?.trim(), command = env.BRIDGE_PROXY_SECRET_COMMAND?.trim()
  if (network !== 'relay') return { network }
  const passThroughHosts = parseRelayAllow(env.BRIDGE_JAIL_RELAY_ALLOW)
  return {
    network,
    ...(bin ? { ironProxyBin: bin } : {}),
    ...(command ? { proxySecretCommand: command } : {}),
    ...(passThroughHosts.length ? { passThroughHosts } : {}),
  }
}

/** Return whichever of the two modes is more confined. */
function maxMode(a: JailMode, b: JailMode): JailMode {
  return MODE_RANK[a] >= MODE_RANK[b] ? a : b
}

/** Truthy env flag: 1/true/yes/on (case-insensitive). Anything else is off. */
function isTruthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase())
}

/** Unknown mode tokens stay off. */
function normalizeMode(value: string | undefined): JailMode {
  const v = (value ?? '').trim().toLowerCase()
  if (v === 'write-jail') return 'write-jail'
  if (v === 'fs-jail') return 'fs-jail'
  return 'off'
}
