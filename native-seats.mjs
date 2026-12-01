import { tsImport } from 'tsx/esm/api'

export const { detectLocalSeats } = await tsImport('./src/local-seats.ts', import.meta.url)
