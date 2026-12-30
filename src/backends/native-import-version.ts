/**
 * Whether an installed runner takes the Bridge's native history import. `since` is the oldest version whose import passed
 * that runner's `*-context-transfer-real.test.ts`; every later version of the same major counts. The exact lists this
 * replaces were always behind: on 24 Dec 2026 they ended at Claude 2.1.346 and Codex 0.177.4 while hosts ran 2.1.358 and
 * 0.180.0, so no conversation could carry its history. When a newer runner breaks the import, the resume of the imported
 * session fails; raise `since` or fix the importer then.
 */
export function nativeImportVersion(installed: string | undefined, since: string): string | undefined {
  const found = /(?:^|[^\w.])(\d+)\.(\d+)\.(\d+)(?![\w.-])/u.exec(installed ?? '')
  if (!found) return undefined
  const version = found.slice(1, 4).map(Number)
  const oldest = since.split('.').map(Number)
  if (version[0] !== oldest[0]) return undefined
  const newer = version[1]! - oldest[1]! || version[2]! - oldest[2]!
  return newer >= 0 ? version.join('.') : undefined
}
