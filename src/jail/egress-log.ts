/** Keep consecutive identical decisions countable in the default human-readable log. */
export function createEgressLog(write: (line: string) => void) {
  let previous: string | undefined
  let additional = 0
  let timer: NodeJS.Timeout | undefined

  function flush() {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (additional) write(`repeat count=${additional} ${previous}`)
    additional = 0
  }

  return {
    log(line: string) {
      if (line !== previous) {
        flush()
        previous = line
        write(line)
        return
      }
      additional++
      timer ??= setTimeout(flush, 1000).unref()
    },
    flush,
  }
}
