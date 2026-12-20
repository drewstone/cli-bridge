import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, resolve, sep } from 'node:path'
import type { NativeSessionBackend, NativeTurnOptions } from '../../backends/types.js'
import { RetainedSessionError } from './types.js'
import type { RetainedTurnInput } from './schema.js'

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
}
/** Larger than any image a model accepts; it bounds what one turn makes the Bridge read into memory. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/**
 * What a retained turn asks of its runner beyond the prompt text: plan mode and native image input.
 *
 * An image part with a `path` reaches the runner as image input when the backend takes one. The file must lie in
 * the session's working directory; only a session with the host user's own setup, which a single-user loopback
 * Bridge alone can make, may name any file that user can read. The prompt keeps its reference line either way.
 *
 * The caller runs this before the turn's run exists, so a refused path or mode leaves the session and its
 * runner process as they were.
 */
export async function nativeTurnOptions(input: {
  backend: (Pick<NativeSessionBackend, 'name'> & Partial<Pick<NativeSessionBackend, 'nativePlanMode' | 'nativeImageInput'>>) | null | undefined
  parts: RetainedTurnInput['parts']
  providerOptions: Record<string, unknown> | null | undefined
  cwd: string | null
  userHost: boolean
}): Promise<NativeTurnOptions | undefined> {
  const mode = input.providerOptions?.permissionMode
  if (mode !== undefined && mode !== 'plan' && mode !== 'default')
    throw new RetainedSessionError('provider_options.permissionMode must be "plan" or "default"', 400, 'invalid_request_error')
  if (mode === 'plan' && input.backend?.nativePlanMode !== true)
    throw new RetainedSessionError(`backend ${input.backend?.name ?? 'unknown'} has no plan mode for a retained turn; `
      + 'its capabilities list no plan interaction', 501, 'capability_denied')
  const images: { path: string; mediaType: string }[] = []
  if (input.backend?.nativeImageInput === true) {
    const cwd = input.cwd
    const root = cwd === null ? null : await realpath(cwd).catch(() => resolve(cwd))
    for (const part of input.parts ?? []) {
      if (part.type !== 'image' || !part.path) continue
      const refuse = (reason: string): never => {
        throw new RetainedSessionError(`image part ${JSON.stringify(part.path)} ${reason}`, 400, 'invalid_request_error')
      }
      const mediaType = part.mediaType?.toLowerCase() ?? IMAGE_MEDIA_TYPES[extname(part.path).toLowerCase()]
      if (!mediaType || !Object.values(IMAGE_MEDIA_TYPES).includes(mediaType)) refuse('is not a PNG, JPEG, GIF or WebP image')
      if (!isAbsolute(part.path)) refuse('must be an absolute path')
      const path = await realpath(part.path).catch(() => refuse('cannot be read on the Bridge host'))
      if (!input.userHost && (root === null || !path.startsWith(root + sep))) refuse('is outside the session working directory')
      const file = await stat(path)
      if (!file.isFile() || file.size === 0 || file.size > MAX_IMAGE_BYTES) refuse('is not a readable image file of at most 20 MB')
      images.push({ path, mediaType: mediaType! })
    }
  }
  if (mode === undefined && images.length === 0) return undefined
  return { ...(mode === undefined ? {} : { permissionMode: mode }), ...(images.length > 0 ? { images } : {}) }
}
