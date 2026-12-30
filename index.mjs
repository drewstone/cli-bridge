import { loadModule } from './load-module.mjs'

const server = await loadModule(new URL('./dist/server.js', import.meta.url), new URL('./src/server.ts', import.meta.url))
export const { loadConfig, localBackends, startServer, detectLocalSeats, listLocalModels } = server
