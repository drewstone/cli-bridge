import type { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'

/** A partial record cannot prove a model or safely identify a diagnostic's origin. */
export function completeCodexLog(buffer: BoundedDiagnosticBuffer): string | undefined {
  if (buffer.totalBytes !== buffer.retainedBytes) return undefined
  const log = buffer.render()
  return log.endsWith('\n') ? log : undefined
}

/** Keep normal launch errors, but never relay the additional subscriber output or
 * its continuation lines to a failed request. Only the model id can leave that stream. */
export function publicCodexStderr(buffer: BoundedDiagnosticBuffer): string {
  if (buffer.totalBytes !== buffer.retainedBytes) return ''
  return publicCodexText(buffer.render())
}

/** Codex's output up to its first subscriber (telemetry) line: what the driver's own failure messages may relay. */
export function publicCodexText(log: string): string {
  const trace = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z +(?:INFO|WARN) |\{.*"level":"(?:INFO|WARN)"|.*(?:turn\{.*thread\.id=|"name":"turn"))/mu.exec(log)
  return trace ? log.slice(0, trace.index) : log
}

/** A longer line is dropped whole: the reports are one short line each. */
const REPORT_LINE_MAX = 64 * 1024

/**
 * The models Codex's server named in an app-server's JSON log (LOG_FORMAT=json), by turn. Codex core writes this line only
 * when the response's own header names the requested model; a different one is the `model/rerouted` notification. The turn
 * span alone is the configured model, and text inside a line (tool output, a prompt) is never read as evidence.
 */
export class CodexServedModels {
  private line = ''
  private readonly reports: { thread: unknown; turn: string; model: string }[] = []

  append(chunk: string): void {
    const lines = (this.line + chunk).split('\n')
    this.line = lines.pop()!
    // What follows of a dropped line must not parse as a line of its own.
    if (this.line.length > REPORT_LINE_MAX) this.line = '!'
    for (const line of lines) {
      if (!line.includes('server reported model')) continue
      let event: { level?: unknown; target?: unknown; fields?: { message?: unknown }; spans?: unknown } | null
      try { event = JSON.parse(line) } catch { continue }
      if (event?.level !== 'INFO' || event.target !== 'codex_core::session' || !Array.isArray(event.spans)) continue
      const model = /^server reported model (\S+) \(matches requested model\)$/u.exec(String(event.fields?.message ?? ''))?.[1]
      const turn = (event.spans as (Record<string, unknown> | null)[]).findLast((span) => span?.name === 'turn')
      const id = turn?.['turn.id']
      if (model && turn && turn.model === model && typeof id === 'string') this.reports.push({ thread: turn['thread.id'], turn: id, model })
    }
  }

  /** What was reported for these turns of this thread; every report read so far is then forgotten. */
  take(thread: string, turns: ReadonlySet<string>): string[] {
    return this.reports.splice(0).filter((report) => report.thread === thread && turns.has(report.turn)).map((report) => report.model)
  }
}

/** exec emits text even with LOG_FORMAT=json. A fresh process handles one turn,
 * including on resume. Bind its report to the JSONL thread, rejecting ambiguity. */
export function confirmedExecReport(buffer: BoundedDiagnosticBuffer, thread: string | undefined) {
  const log = completeCodexLog(buffer)
  if (!log || !thread) return
  let report: { turn: string; model: string } | undefined
  for (const line of log.split('\n')) {
    if (!line.includes('server reported model') || line.includes('while requested model was')) continue
    const scope = /^\d{4}-\d\d-\d\dT[\d:.]+Z +INFO .*?turn\{[^{}]*?thread\.id=(\S+) turn\.id=([\w:-]+) model=([^\s}]+)[^{}]*\}/u.exec(line)
    const match = /codex_core::session: server reported model (\S+) \(matches requested model\)$/u.exec(line)
    if (!scope || !match || scope[1] !== thread || !scope[2] || !scope[3] || scope[3] !== match[1]) return
    if (report && (report.turn !== scope[2] || report.model !== scope[3])) return
    report = { turn: scope[2], model: scope[3] }
  }
  return report
}
