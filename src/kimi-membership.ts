import { HARNESS_ROWS } from '@tangle-network/cli-agent-registry/harness-contracts'

// Older registry packages predate the sign-in rows. Keep the same two official
// services until the bridge takes the release with regional Kimi accounts.
// https://github.com/MoonshotAI/kimi-code/blob/5ee2c92e37516b7cb4dbc3315d1e6de9959caee2/packages/account/src/region.ts
type Login = { hosts: readonly (string | { host: string })[] }
const row = HARNESS_ROWS['kimi-code'] as typeof HARNESS_ROWS['kimi-code'] & { signIn?: readonly Login[] }
const hosts = row.signIn?.flatMap(login => login.hosts.map(host => typeof host === 'string' ? host : host.host))
export const kimiHosts = hosts?.filter(host => /^(?:api|auth)\.kimi\.(?:ai|com)$/u.test(host))
  ?? ['auth.kimi.ai', 'api.kimi.ai', 'auth.kimi.com', 'api.kimi.com']
export const kimiMembershipEndpoints = new Set(kimiHosts.filter(host => host.startsWith('api.')).map(host => `https://${host}/coding/v1`))
