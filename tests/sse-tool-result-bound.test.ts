/**
 * A tool result too large for a consumer's event-content bound reaches the wire cut, with a
 * marker, instead of whole. Braid validates each tool part against agent-interface's 1 MiB
 * serialized bound and ended four kimi lanes on 23 Dec when one `part.state.output` exceeded it
 * (ops-board #12254).
 */
import { describe, expect, it } from 'vitest'
import { deltaToOpenAIChunk, makeChunkMeta, TOOL_RESULT_TEXT_MAX_UNITS } from '../src/streaming/sse.js'

const CONSUMER_EVENT_CONTENT_MAX_BYTES = 1024 * 1024

function wireToolResults(output: string | undefined, error?: string) {
  const line = deltaToOpenAIChunk({
    tool_results: [{
      id: 'call_1',
      name: 'Bash',
      status: error === undefined ? 'completed' : 'error',
      ...(output === undefined ? {} : { output }),
      ...(error === undefined ? {} : { error }),
    }],
  }, makeChunkMeta('kimi'))
  expect(line).not.toBeNull()
  const chunk = JSON.parse(line!.replace(/^data: /, '').trim())
  return chunk.choices[0].delta.tool_results as Array<{ output?: string; error?: string }>
}

describe('tool result bound on the SSE wire', () => {
  it('cuts a 3 MiB tool output to fit the consumer bound, keeping its head, tail and a marker', () => {
    const output = `HEAD${'x'.repeat(3 * 1024 * 1024)}TAIL`
    const [result] = wireToolResults(output)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(CONSUMER_EVENT_CONTENT_MAX_BYTES)
    expect(result!.output!.startsWith('HEAD')).toBe(true)
    expect(result!.output!.endsWith('TAIL')).toBe(true)
    expect(result!.output).toMatch(/\[cli-bridge: \d+ of 3145736 characters omitted from this tool result\]/)
  })

  it('keeps the serialized size under the bound when every character escapes', () => {
    const [result] = wireToolResults('\u0001'.repeat(2 * 1024 * 1024))
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(CONSUMER_EVENT_CONTENT_MAX_BYTES)
  })

  it('cuts an oversized error the same way', () => {
    const [result] = wireToolResults(undefined, 'e'.repeat(2 * 1024 * 1024))
    expect(result!.error!.length).toBeLessThan(TOOL_RESULT_TEXT_MAX_UNITS + 200)
    expect(result!.error).toContain('characters omitted from this tool result')
  })

  it('never splits a surrogate pair at either cut', () => {
    const [result] = wireToolResults(`a${'😀'.repeat(TOOL_RESULT_TEXT_MAX_UNITS)}b`)
    expect(result!.output).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  it('passes a tool output within the bound through unchanged', () => {
    const output = 'y'.repeat(TOOL_RESULT_TEXT_MAX_UNITS)
    expect(wireToolResults(output)[0]!.output).toBe(output)
  })
})
