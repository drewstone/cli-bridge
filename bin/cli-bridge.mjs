#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

try {
  const { values } = parseArgs({ options: { version: { type: 'boolean', short: 'v' }, seats: { type: 'boolean' },
    'retire-pools': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  // The version and the usage line answer without loading the server.
  if (values.version) console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
  else if (values.help) console.log('Usage: cli-bridge [--version | --seats | --retire-pools] [--json]')
  else if (values['retire-pools']) {
    if (values.seats) throw new Error('--retire-pools cannot be combined with --seats')
    const { retirePools } = await import('./retire-pools.mjs')
    const receipt = await retirePools()
    console.log(values.json ? JSON.stringify(receipt) : `Retired ${Object.keys(receipt.slots).length} pool slots; containers and data preserved`)
  } else if (values.seats) {
    const { detectLocalSeats } = await import('../index.mjs')
    const seats = await detectLocalSeats()
    console.log(values.json ? JSON.stringify(seats) : seats.map((seat) =>
      `${seat.harness}${seat.provider ? `/${seat.provider}` : ''}: ${seat.status} ` +
      `(${seat.authMode}${seat.credential === 'plan_key' ? ', plan key' : ''})${seat.fix ? `; run: ${seat.fix}` : ''}`).join('\n'))
  } else if (values.json) throw new Error('--json requires --seats or --retire-pools')
  else {
    // The model listing's OpenCode reads take about as long as the server takes to load, so they start first and the
    // listing's first read joins them (src/opencode-reads.ts). A start that fails stops them.
    const { loadModule } = await import('../load-module.mjs')
    const { startListingReads } = await loadModule(new URL('../dist/opencode-reads.js', import.meta.url),
      new URL('../src/opencode-reads.ts', import.meta.url))
    const reads = new AbortController()
    try {
      startListingReads(reads.signal)
      await (await import('../index.mjs')).startServer()
    } catch (error) {
      reads.abort()
      throw error
    }
  }
} catch (error) {
  const failure = { code: error.code ?? 'BRIDGE_START_FAILED', cause: error.message, fix: error.fix ?? 'cli-bridge --help' }
  if (process.argv.includes('--json')) console.log(JSON.stringify(failure))
  else console.error(`cli-bridge: ${failure.cause}; run: ${failure.fix}`)
  process.exitCode = 1
}
