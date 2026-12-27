import { constants, existsSync } from 'node:fs'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CONTRACT_MAX_JSON_BYTES, type AgentProfile } from '@tangle-network/agent-interface'
import { locateDeclaredSessionFiles, readHeldSessionFile } from '@tangle-network/harness-sessions'
import { parseDocument, stringify } from 'yaml'
import { z } from 'zod'
import { BackendError } from './types.js'

const roots = ['.opencode/agent', '.opencode/agents']
const profileFields = new Set(['name', 'description', 'harness', 'version', 'tags', 'permissions', 'tools'])
const action = z.enum(['ask', 'deny', 'allow'])
const subagent = z.strictObject({
  description: z.string().optional(),
  mode: z.enum(['subagent', 'all']).optional(),
  permission: z.union([action, z.record(z.string(), z.union([action, z.record(z.string(), action)]))]).optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  model: z.string().min(1).optional(),
  variant: z.string().min(1).optional(),
  hidden: z.boolean().optional(),
  disable: z.boolean().optional(),
  steps: z.number().int().positive().optional(),
  maxSteps: z.number().int().positive().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  color: z.string().optional(),
})
const substitutions = /\{\s*(?:env|file)\s*:|!`|(?:^|\s)@(?=[\w./~"'])/imu

function refusal(reason: string): BackendError {
  return new BackendError('OpenCode cannot import project agents for this profile: ' + reason, 'capability_denied', undefined,
    { providerDispatch: 'not_started' })
}

/** Import just delegation definitions, without enabling OpenCode's project config, plugins or instructions. */
export async function importOpenCodeProjectAgents(
  profile: AgentProfile | null, cwd: string | undefined, configDir: string | undefined, protectedModel?: string | null,
): Promise<void> {
  if (!profile || !Object.keys(profile).every(key => profileFields.has(key))) return
  if (!cwd || !configDir) throw refusal('a private workspace config is required')
  if (!roots.some(root => existsSync(join(cwd, root)))) return

  const workspace = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const { files, rejected } = await locateDeclaredSessionFiles({
      home: workspace, uid: (await workspace.stat()).uid, maxEntries: 512,
      stores: roots.map(root => ({ store: root, root, matches: path => path.endsWith('.md') })),
    })
    try {
      if (rejected.length) throw refusal('the workspace agent inventory could not be read safely')
      let remaining = CONTRACT_MAX_JSON_BYTES
      for (const file of files) {
        const relative = file.path.slice(file.store.length + 1)
        if (!/^(?:[\w-]+\/)*[\w-]+\.md$/u.test(relative)) throw refusal('unsupported agent file name')
        if ((await file.handle.stat()).nlink !== 1) throw refusal('an agent file must have a single link')
        const bytes = await readHeldSessionFile(file.handle, remaining)
        remaining -= bytes.length
        const content = literalSubagent(new TextDecoder('utf-8', { fatal: true }).decode(bytes), protectedModel)
        if (content === undefined) continue
        const destination = join(configDir, 'agents', relative)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, content, { flag: 'wx', mode: 0o600 })
      }
    } finally { await Promise.all(files.map(file => file.handle.close())) }
  } catch (error) {
    if (error instanceof BackendError) throw error
    throw refusal('the agent definitions could not be bound to the private configuration')
  } finally { await workspace.close() }
}

function literalSubagent(text: string, protectedModel: string | null | undefined): string | undefined {
  const parts = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(text)
  if (!parts) throw refusal('a Markdown agent needs YAML frontmatter')
  const doc = parseDocument(parts[1]!, { schema: 'core', uniqueKeys: true })
  if (doc.errors.length || doc.warnings.length) throw refusal('unsupported agent frontmatter')
  const metadata: unknown = doc.toJS({ maxAliasCount: 0 })
  if (metadata && typeof metadata === 'object' && 'mode' in metadata && metadata.mode === 'primary') return undefined
  const parsed = subagent.safeParse(metadata)
  if (!parsed.success) throw refusal('unsupported project subagent settings')
  if (protectedModel !== undefined && parsed.data.model !== undefined && parsed.data.model !== protectedModel) {
    throw refusal('an agent selected a different model from the protected request')
  }
  if (substitutions.test(text) || substitutions.test(JSON.stringify(parsed.data))) throw refusal('agent interpolation is unsupported')
  return '---\n' + stringify({ ...parsed.data, mode: 'subagent' }) + '---\n' + parts[2]
}
