/**
 * The tiny Pi extension that turns tool approval into the native dialog the shared pi-rpc client puts to the
 * caller (sdk-cli-runner `wire/pi-rpc`, `PI_PERMISSION_DIALOG`): a `confirm` titled `tangle.permission` whose
 * message is `{"toolName": ..., "input": ...}` as JSON. A refused or unanswerable confirmation blocks the tool.
 */
export function piInteractionExtension(): string {
  return `export default function (pi) {
  pi.on('tool_call', async (event, ctx) => {
    if (!ctx.hasUI) return { block: true, reason: 'interactive approval is unavailable' }
    const toolName = String(event.toolName ?? 'tool')
    const allowed = await ctx.ui.confirm('tangle.permission', JSON.stringify({ toolName, input: event.input ?? event.args ?? null }))
    if (allowed !== true) return { block: true, reason: 'permission denied' }
    return undefined
  })
}
`
}
