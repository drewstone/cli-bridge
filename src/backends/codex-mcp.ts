import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { McpServerSpec } from './types.js'
import { scopeCodexTurnConfig } from '../codex-config.js'

/**
 * A private CODEX_HOME preserves operator model/provider settings and replaces
 * ambient MCP/projects with this turn's MCP servers. The source is the resolved
 * operator auth home's config, never a request-supplied workspace path.
 * Host auth links retain native refresh; confined turns use access-only seeds.
 * Session cleanup retains native state; one-shot cleanup removes the home.
 */
export interface MaterializedCodexHome {
  /** Directory to pass via `CODEX_HOME` env. */
  homePath: string
  /** Names actually written. */
  serverNames: string[]
  cleanup(): void
}

export function materializeMcpServersForCodex(
  specs: Record<string, McpServerSpec> | null,
  authSourcePath?: string,
  sessionHome?: string,
): MaterializedCodexHome | null {
  if (!specs && !sessionHome) return null

  const { lines, serverNames } = codexMcpConfig(specs)
  if (serverNames.length === 0 && !sessionHome) return null
  const configPath = authSourcePath && join(dirname(authSourcePath), 'config.toml')
  const base = configPath && existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const config = scopeCodexTurnConfig(base, lines.join('\n\n') + '\n')

  // Codex aborts if CODEX_HOME is under the system tmpdir on some
  // platforms — use the user's HOME/.cache as a stable parent.
  const baseDir = sessionHome ?? mkdtempSync(join(stableTmpRoot(), 'cli-bridge-codex-'))
  // A session keeps native rollouts and indexes, never the previous turn's auth link.
  for (const name of ['config.toml', 'auth.json']) rmSync(join(baseDir, name), { force: true })
  writeFileSync(join(baseDir, 'config.toml'), config, { mode: 0o600 })

  if (authSourcePath) {
    try {
      if (existsSync(authSourcePath)) symlinkSync(resolve(authSourcePath), join(baseDir, 'auth.json'))
    } catch {
      // Best-effort: Codex without auth.json reports its own auth error.
    }
  }

  return {
    homePath: baseDir,
    serverNames,
    cleanup: () => {
      try {
        if (sessionHome) {
          for (const name of ['config.toml', 'auth.json']) rmSync(join(baseDir, name), { force: true })
        } else {
          rmSync(baseDir, { recursive: true, force: true })
        }
      } catch {
        // best-effort
      }
    },
  }
}

/** One server as Codex's `mcp_servers.<name>` table takes it, keys in the order they are written. */
type CodexMcpServer = Record<string, string | number | string[] | Record<string, string>>

/** The servers Codex can be given: enabled, launchable, and named so the table key needs no quoting. */
function codexMcpServers(specs: Record<string, McpServerSpec> | null): Array<[string, CodexMcpServer]> {
  const servers: Array<[string, CodexMcpServer]> = []
  for (const [name, spec] of Object.entries(specs ?? {})) {
    if (spec.enabled === false) continue
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      // Codex's TOML table key parser is strict; skip names that would
      // require quoting and could collide with other config keys.
      continue
    }
    const server: CodexMcpServer = {}
    if (spec.type === 'http' || (spec.url && spec.type !== 'sse' && !spec.command)) {
      if (!spec.url) continue
      server.url = spec.url
      if (spec.headers && Object.keys(spec.headers).length) server.http_headers = spec.headers
      // codex tool-call timeout key — verified against `codex mcp get`
      // round-trip. Other names (`tool_timeout_ms`, `request_timeout_ms`)
      // are silently dropped by the parser.
      if (spec.timeout) server.tool_timeout_sec = Math.max(1, Math.round(spec.timeout / 1000))
    } else {
      if (!spec.command) continue
      server.command = spec.command
      if (spec.args && spec.args.length) server.args = spec.args
      if (spec.env && Object.keys(spec.env).length) server.env = spec.env
      // codex stdio servers use `tool_timeout_sec` for per-call and
      // `startup_timeout_sec` for the launch handshake. We map a
      // single caller-provided `timeout` to BOTH so generous values
      // unblock long-running tools without separately requiring the
      // caller to fiddle with handshake timing.
      if (spec.timeout) {
        const secs = Math.max(1, Math.round(spec.timeout / 1000))
        server.tool_timeout_sec = secs
        server.startup_timeout_sec = secs
      }
    }
    servers.push([name, server])
  }
  return servers
}

function codexMcpConfig(specs: Record<string, McpServerSpec> | null): {
  lines: string[]
  serverNames: string[]
} {
  const servers = codexMcpServers(specs)
  return {
    lines: servers.map(([name, server]) => [`[mcp_servers.${name}]`, ...Object.entries(server).map(([key, value]) =>
      `${key} = ${typeof value === 'number' ? value : typeof value === 'string' ? tomlString(value)
        : Array.isArray(value) ? tomlStringArray(value) : tomlInlineTable(value)}`)].join('\n')),
    serverNames: servers.map(([name]) => name),
  }
}

/**
 * The same servers as `thread/start` config overrides, one dotted `mcp_servers.<name>` key each, so they join
 * the servers of the Codex home the thread already reads instead of replacing them. A session with the host
 * user's configuration runs on the user's own Codex home, which the Bridge never writes; the overrides travel on
 * the app-server's stdin, so a server's headers and environment stay out of the process arguments.
 */
export function codexMcpThreadConfig(specs: Record<string, McpServerSpec> | null): Record<string, CodexMcpServer> | undefined {
  const servers = codexMcpServers(specs)
  return servers.length === 0 ? undefined : Object.fromEntries(servers.map(([name, server]) => [`mcp_servers.${name}`, server]))
}

function stableTmpRoot(): string {
  // Prefer ~/.cache so codex's "not in /tmp" guard doesn't trip.
  // `tmpdir()` (typically /tmp) is the documented fallback. The
  // function is sync because the call sites are sync; HOME is always
  // set on supported platforms.
  const home = process.env.HOME
  if (home) {
    try {
      const cache = join(home, '.cache')
      mkdirSync(cache, { recursive: true, mode: 0o700 })
      return cache
    } catch {
      // fallthrough
    }
  }
  return tmpdir()
}


function tomlString(s: string): string {
  // Use TOML's basic string with conservative escaping. Codex's TOML
  // parser handles `\"`, `\\`, `\n`, `\t` — escape the dangerous set
  // and trust UTF-8 for the rest.
  const escaped = s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}

function tomlStringArray(items: string[]): string {
  return `[${items.map(tomlString).join(', ')}]`
}

function tomlInlineTable(map: Record<string, string>): string {
  const entries = Object.entries(map).map(([k, v]) => {
    const key = /^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k)
    return `${key} = ${tomlString(v)}`
  })
  return `{ ${entries.join(', ')} }`
}
