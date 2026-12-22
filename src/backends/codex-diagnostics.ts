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
