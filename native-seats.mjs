import { loadModule } from './load-module.mjs'

export const { detectLocalSeats } = await loadModule(new URL('./dist/local-seats.js', import.meta.url),
  new URL('./src/local-seats.ts', import.meta.url))
