import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  assertOpenCodePublicFreeModel,
  isNativeOpenCodeFreeModel,
  readOpenCodeCatalogModel,
} from '../src/opencode-native-catalog.mjs'

/**
 * The bridge model a live OpenCode free-tier test runs: `CLI_BRIDGE_LIVE_MODEL` when set, otherwise the first
 * model that the installed binary's catalog and OpenCode's public catalog both price at zero on OpenCode's own
 * endpoint, which is what admission and the free seat require. OpenCode retires free models without notice
 * (`glm-5.3-flash-free` had left the public catalog by 2026-12-06), so a named default goes stale. Undefined
 * when no model is confirmed free, and the caller skips.
 */
export async function liveOpenCodeFreeModel(bin: string): Promise<string | undefined> {
  if (process.env.CLI_BRIDGE_LIVE_MODEL) return process.env.CLI_BRIDGE_LIVE_MODEL
  let listed: string
  try {
    ({ stdout: listed } = await promisify(execFile)(bin, ['models', 'opencode', '--verbose', '--pure'],
      { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }))
  } catch {
    return undefined
  }
  const ids = listed.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').split('\n')
    .map((line) => /^opencode\/([a-z0-9][a-z0-9._-]{0,127})$/u.exec(line.trimEnd())?.[1])
    .filter((id): id is string => !!id && isNativeOpenCodeFreeModel(readOpenCodeCatalogModel(listed, 'opencode', id), id))
  for (const id of ids) {
    try {
      await assertOpenCodePublicFreeModel(id)
      return `opencode/opencode/${id}`
    } catch {
      // Listed free by this binary but not by the public catalog now.
    }
  }
  return undefined
}
