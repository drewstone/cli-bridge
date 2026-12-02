import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { ClaudeBackend } from '../src/backends/claude.js'
import type { ChatRequest } from '../src/backends/types.js'
import type { Spawner } from '../src/executors/types.js'

const RECORDED_PROSE = 'The assistant replied with the single word "pong". The run finished with status completed.'

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'findings'],
  properties: {
    answer: { type: 'string' },
    findings: { type: 'array' },
  },
}

const report = {
  answer: 'The assistant replied with the single word pong.',
  findings: [{ excerpt: 'Reply with the single word pong.' }],
}

describe('Claude findings schema', () => {
  it('returns the findings schema instead of the recorded Claude prose', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'claude-json-schema-')))
    const script = `
      const args = process.argv.slice(1)
      const schemaIndex = args.indexOf('--json-schema')
      const prose = ${JSON.stringify(RECORDED_PROSE)}
      const report = ${JSON.stringify(report)}
      const proseOnly = args.includes('keep the recorded prose')
      const structured = schemaIndex < 0 || proseOnly ? undefined : report
      const emit = (value) => console.log(JSON.stringify(value))
      emit({ type: 'system', subtype: 'init', session_id: 'native-session' })
      emit({ type: 'assistant', message: { id: 'msg', model: 'claude-sonnet', content: [{ type: 'text', text: prose }] } })
      emit({ type: 'result', subtype: 'success', session_id: 'native-session', result: prose, is_error: false,
        usage: { input_tokens: 3, output_tokens: 2 }, total_cost_usd: 0,
        ...(structured === undefined ? {} : { structured_output: structured }) })
    `
    const spawner: Spawner = async (_bin, args, opts) => {
      const child = spawn(process.execPath, ['-e', script, '--', ...args], {
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      return { child, release() {}, spawnError: () => null }
    }
    const backend = new ClaudeBackend({ bin: 'claude', harness: 'claude-code', timeoutMs: 5_000, spawner })
    const req: ChatRequest = {
      cwd,
      session_id: 'claude-schema',
      mode: 'byob',
      model: 'claude-code/anthropic/sonnet',
      messages: [{ role: 'user', content: 'What did the assistant reply?' }],
      agent_profile: {
        name: 'trace analyst',
        harness: 'claude-code',
        tools: { Read: true },
        model: {
          metadata: {
            extraBody: {
              response_format: {
                type: 'json_schema',
                json_schema: { name: 'trace_analysis_report', schema, strict: true },
              },
            },
          },
        },
      },
    }
    try {
      let text = ''
      for await (const delta of backend.chat(req, null, new AbortController().signal)) text += delta.content ?? ''
      expect(JSON.parse(text)).toEqual(report)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('leaves the recorded prose as a prose completion when Claude returns no schema value', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'claude-json-schema-prose-')))
    const script = `
      const args = process.argv.slice(1)
      const prose = ${JSON.stringify(RECORDED_PROSE)}
      const emit = (value) => console.log(JSON.stringify(value))
      emit({ type: 'system', subtype: 'init', session_id: 'native-session' })
      emit({ type: 'assistant', message: { id: 'msg', model: 'claude-sonnet', content: [{ type: 'text', text: prose }] } })
      emit({ type: 'result', subtype: 'success', session_id: 'native-session', result: prose, is_error: false,
        usage: { input_tokens: 3, output_tokens: 2 }, total_cost_usd: 0 })
    `
    const spawner: Spawner = async (_bin, args, opts) => {
      const child = spawn(process.execPath, ['-e', script, '--', ...args], {
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      return { child, release() {}, spawnError: () => null }
    }
    const backend = new ClaudeBackend({ bin: 'claude', harness: 'claude-code', timeoutMs: 5_000, spawner })
    const req: ChatRequest = {
      cwd,
      session_id: 'claude-schema-prose',
      mode: 'byob',
      model: 'claude-code/anthropic/sonnet',
      messages: [{ role: 'user', content: 'keep the recorded prose' }],
      agent_profile: {
        name: 'trace analyst',
        harness: 'claude-code',
        tools: { Read: true },
        model: {
          metadata: {
            extraBody: {
              response_format: {
                type: 'json_schema',
                json_schema: { name: 'trace_analysis_report', schema, strict: true },
              },
            },
          },
        },
      },
    }
    try {
      let text = ''
      for await (const delta of backend.chat(req, null, new AbortController().signal)) text += delta.content ?? ''
      expect(text).toBe(RECORDED_PROSE)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
