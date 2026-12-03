import { isAbsolute, join } from 'node:path'
import { backendHome } from '../jail/auth-preserve.js'
import { readNativeState } from './native-state.js'

export const OPENCODE_NATIVE_AUTH_STORE = 'opencode/auth.json'

export function openCodeDataHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : join(env.HOME?.trim() || backendHome(), '.local/share')
}

export function readOpenCodeNativeAuth(env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  return readNativeState(join(openCodeDataHome(env), OPENCODE_NATIVE_AUTH_STORE))
}
