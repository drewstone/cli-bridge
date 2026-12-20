/**
 * OpenClaw's own configuration for a launch on its ACP wire. `openclaw acp` bridges to a Gateway (the row's
 * companion) and refuses per-session `mcpServers`, so a turn's MCP servers ride a private copy of the
 * operator's config (OPENCLAW_CONFIG_PATH, else ~/.openclaw/openclaw.json). The copy also runs the Gateway in
 * local mode on the companion's loopback port and token, which `gateway run` requires, and gives the session its
 * own state directory: a Gateway holds its state database, which another session's Gateway would find busy.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerSpec } from './types.js'
import { BackendError } from './types.js'
import type { AgentConfigFile } from './wire-backend.js'

/** The variables OpenClaw's row names for its Gateway's port and token (its `companion`). */
const PORT_ENV = 'OPENCLAW_GATEWAY_PORT'
const TOKEN_ENV = 'OPENCLAW_GATEWAY_TOKEN'

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** OpenClaw's `mcp.servers` entries for the turn's servers. */
function openclawServers(specs: Record<string, McpServerSpec> | null): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {}
  for (const [name, spec] of Object.entries(specs ?? {})) {
    if (spec.enabled === false) continue
    if (spec.command) {
      servers[name] = { command: spec.command, ...(spec.args?.length ? { args: spec.args } : {}), ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}) }
    } else if (spec.url) {
      servers[name] = { url: spec.url, transport: spec.type === 'sse' ? 'sse' : 'streamable-http',
        ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}) }
    } else throw new BackendError(`backend openclaw cannot mount MCP server ${JSON.stringify(name)}: it names neither a command nor a url`, 'not_configured')
    if (spec.timeout !== undefined) servers[name]!.requestTimeoutMs = spec.timeout
  }
  return servers
}

/**
 * The private config and state for one OpenClaw launch. The copy lives in its own directory, so a config that
 * includes other files by relative path is refused.
 */
export function openclawConfigFile(specs: Record<string, McpServerSpec> | null, reach: Record<string, string>): AgentConfigFile {
  const servers = openclawServers(specs)
  const source = process.env.OPENCLAW_CONFIG_PATH || join(process.env.HOME || homedir(), '.openclaw', 'openclaw.json')
  let config: Record<string, unknown> = {}
  if (existsSync(source)) {
    const text = readFileSync(source, 'utf8')
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch {
      throw new BackendError(`backend openclaw cannot copy ${source}: it is not plain JSON`, 'not_configured')
    }
    if (!record(parsed)) throw new BackendError(`backend openclaw cannot copy ${source}: it is not a JSON object`, 'not_configured')
    if (text.includes('$include')) throw new BackendError(`backend openclaw cannot copy ${source}: it includes other files by relative path`, 'not_configured')
    config = parsed as Record<string, unknown>
  }
  const port = Number(reach[PORT_ENV])
  const token = reach[TOKEN_ENV]
  if (!Number.isInteger(port) || !token) throw new Error(`openclaw's registry launch names no ${PORT_ENV} and ${TOKEN_ENV} companion`)
  const mcp = record(config.mcp) ?? {}
  const dir = mkdtempSync(join(tmpdir(), 'cli-bridge-openclaw-'))
  const path = join(dir, 'openclaw.json')
  const state = join(dir, 'state')
  const merged = {
    ...config,
    mcp: { ...mcp, servers: { ...(record(mcp.servers) ?? {}), ...servers } },
    gateway: { ...record(config.gateway), mode: 'local', port, bind: 'loopback', auth: { mode: 'token', token } },
  }
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 })
  return {
    env: { OPENCLAW_CONFIG_PATH: path, OPENCLAW_STATE_DIR: state, OPENCLAW_NONINTERACTIVE: '1' },
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } },
  }
}
