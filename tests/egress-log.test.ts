import { expect, it, vi } from 'vitest'
import { createEgressLog } from '../src/jail/egress-log.js'

it('retains counts while a decision repeats, changes, or the relay closes', () => {
  vi.useFakeTimers()
  try {
    const lines: string[] = []
    const audit = createEgressLog(line => lines.push(line))
    const denied = 'deny host=registry.npmjs.org:443 status=403'
    const allowed = 'allow host=example.org:443'
    for (let i = 0; i < 10_000; i++) audit.log(denied)
    expect(lines).toEqual([denied])
    vi.advanceTimersByTime(1000)
    expect(lines).toEqual([denied, `repeat count=9999 ${denied}`])
    audit.log(denied)
    audit.log(allowed)
    audit.log(allowed)
    audit.flush()
    audit.flush()
    expect(lines.slice(2)).toEqual([`repeat count=1 ${denied}`, allowed, `repeat count=1 ${allowed}`])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
