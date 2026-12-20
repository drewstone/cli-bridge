# Interactive terminal sessions

The Bridge can run a coding agent's own terminal UI (every harness whose registry row declares a terminal launch: Claude Code, Codex, Pi, OpenCode, Kimi Code, Hermes, Factory Droid, Exo, OpenClaw, Prime, nanocode, Amp) as a retained session:
start it, attach, type, resize, detach, reattach and stop it. The session survives the client. Beside the terminal
bytes the Bridge emits canonical events read from the runner's own session record, so a client can journal the
session without parsing terminal output.

## The one rule

Every body on these routes is an `@tangle-network/agent-interface` schema, inside the same `{ success, data }`
envelope the sandbox sidecar uses (`@tangle-network/runtime-contracts/interactive-session-http`). A provider maps each
`AgentInteractiveSession` method to one route and adds no shape, so a client sees the same
`AgentInteractiveSession` and `AgentInteractiveTerminalSession` it gets from a sandbox provider.

Two things differ from the sidecar, both below the client shape:
- Terminal frames travel over SSE plus POST, where the sidecar uses a WebSocket. The frames are the same
  `TerminalOutputEvent` objects. The Bridge has no WebSocket server; every Bridge stream is SSE with a replay cursor.
- The Bridge adds an observer stream of canonical events.

## Routes

`:sid` is `run.sessionId` of the start request. `GET /v1/interactive` says what this Bridge can do: the nine
`interactiveAgent` flags (`start control status attach reattach sendPrompt input resize stop`), and for each runner
whether its binary is installed.

| `AgentInteractiveSession` | Route | Request body | `data` on 200 |
|---|---|---|---|
| `startInteractive(start)` | `POST /v1/interactive/:sid` | `AgentInteractiveSessionStart` | sidecar start data: `{ state:"running", ref, control, streamUrl }` or `{ state:"exited", ref, control, endedAt, reason, exitCode?, exitSignal? }` |
| `status()` | `GET /v1/interactive/:sid` | none | `{ status: AgentInteractiveSessionStatus }` |
| `claimControl(req)` | `POST /v1/interactive/:sid/control` | `AgentInteractiveSessionControlClaimRequest` | `AgentInteractiveSessionControlClaimAcknowledgement` |
| (validate a claim) | `POST /v1/interactive/:sid/control/validate` | `{ ref, control }` | `{ valid: true }` |
| `attach(attach)` | `POST /v1/interactive/:sid/terminal/attach` | `{ ref, ...AgentInteractiveSessionAttach }` (`control`, `cols?`, `rows?`) | `{ status:"attached"\|"reattached", mode:"attach", ref: TerminalSessionRef, attachCount, cursors: TerminalReplayWindow, control }`; the connection id is `ref.connectionId` |
| `terminal.events({since})` | `GET /v1/interactive/:sid/terminal?connectionId=&since=` | none | SSE, one `TerminalOutputEvent` per message |
| `terminal.input(input)` | `POST /v1/interactive/:sid/terminal/input` | `{ connectionId, control, data }` | `{ accepted: true }` |
| `terminal.resize(size)` | `POST /v1/interactive/:sid/terminal/resize` | `{ connectionId, control, cols, rows }` | `{ cols, rows }` |
| `terminal.detach()` / `close()` | `POST /v1/interactive/:sid/terminal/detach` | `{ connectionId }` | `TerminalDetachAck` (`detached`) |
| `sendPrompt(cmd)` | `POST /v1/interactive/:sid/prompt` | `AgentInteractiveSessionPromptCommand` | `AgentInteractiveSessionPromptAcknowledgement` |
| `stop(cmd)` | `DELETE /v1/interactive/:sid` | `AgentInteractiveSessionStopCommand` | `AgentInteractiveSessionStopAcknowledgement` |
| (observer, new) | `GET /v1/interactive/:sid/events?since=` | none | SSE, one `RuntimeEventEnvelope` per message |
| (list) | `GET /v1/interactive` | none | `{ interactiveAgent, runners: { <harness>: { installed } }, sessions: [{ status }] }` |

Errors use the sidecar's error envelope `{ success:false, error:{ code, message } }`:

| Status | `code` |
|---|---|
| 400 | `invalid_request`, `invalid_start`, `invalid_cwd`, `invalid_cursor`, `unsupported_start` (the profile asks for more than a harness and a model; the message names the fields) |
| 401 | bearer missing or wrong |
| 404 | `unknown_session`, `unknown_connection` (attach again) |
| 409 | `session_running` (a different start for a live `:sid`), `session_limit` (16 running sessions), `stale_control`, `control_expired`, `ref_mismatch`, `not_running`, `prompt_limit`, `prompt_queue_full`, `prompt_in_progress`, `prompt_uncertain`, `terminal_input_unavailable` |
| 410 | `cursor_evicted`; reconnect without a cursor |
| 503 | `runner_missing` (the binary is not installed), `terminal_unavailable` |

## Start

The body is `exactAgentInteractiveSessionStart`-valid: `run` (an `AgentExactRunControlRef` from
`agentInteractiveSessionRunRef`), `profile` with `harness` set, `requestedProfileDigest`, and optional
`initialPrompt`, `cwd`, `cols`, `rows`. The Bridge launches the runner's bare binary in a pseudo-terminal the Bridge
process owns. Claude Code and Pi get a fresh `--session-id <uuid>` per process. Pi requires the
[exact session ID option](https://github.com/earendil-works/pi/blob/cd32f7725fdbddbaecdff5b1e68491563394e0ca/packages/coding-agent/src/cli/args.ts#L302) included in the Bridge installer.
Codex and OpenCode start with their usual `codex [prompt]` and `opencode [--prompt p]` commands. Harness names are the canonical ones: `claude-code`, `codex`,
`pi`, `opencode`.

- The runner starts with the Bridge user's own home, config, login, skills, hooks, MCP servers and memory files. v1
  materializes nothing from `profile` beyond `harness` and the model: a profile that asks for more is refused with 400
  and the unsupported paths named, never dropped silently.
- Replaying the same start (same `run`) returns the same `ref`, running or exited. A different start for a `:sid`
  whose process is live is 409.
- `ref.preparationReceipt` is built the way the sidecar builds its own (identities and digests only), with workspace
  provider `cli-bridge`, isolation `shared` and no axis results. `control` is the bootstrap claim: generation 1,
  holder `cli-bridge`, 15 minute expiry. A coordinator claims with `expectedGeneration: 1`.

## Auth

The Bridge's bearer covers every route (`Authorization: Bearer`, constant-time compare, the existing middleware).
With no bearer configured the Bridge listens on loopback only. Reads (status, terminal stream, observer stream) need
the bearer alone. Writes (attach, input, resize, prompt, stop) also need the current control claim for the exact
`ref`: same `refDigest`, `generation` and `leaseId`, not expired. A stale claim is 409 with the current generation.
Expiry blocks writes and never kills the runner.

## Terminal bytes

`GET .../terminal` is `text/event-stream`. Each message has `id: <seq>` for output frames and `data:` holding one
JSON `TerminalOutputEvent`:

```
data: {"type":"ready","cols":120,"rows":36}
id: 41
data: {"type":"output","seq":41,"data":"\u001b[2K\u001b[1G> "}
data: {"type":"resize","cols":100,"rows":30}
data: {"type":"exit","exitCode":0}
```

- The stream always opens with `ready`, with or without a cursor.
- `data` is the runner's output decoded as UTF-8 by a streaming decoder, so a frame never splits a code point. Frames
  are also cut between whole escape sequences, never inside one. A frame is at most 8,192 characters. `seq` starts
  at 1 and grows by one per frame.
- Input: `POST .../terminal/input` with `data` as UTF-8 text, written to the terminal as bytes in arrival order. Keys
  are whatever the user's terminal sent (`\r`, `\u001b[A`, `\u0003`). At most 16,384 characters per call.
- Resize: `POST .../terminal/resize` sets the terminal size and the runner gets SIGWINCH. Every attached reader sees
  a `resize` frame. The last resize wins.
- Terminal queries (cursor position, device attributes, colors, capabilities) are answered once. While a connection
  is attached, the client's terminal answers and the client forwards the answer as input. A client that attaches
  within one second of the query still receives it. After that second with nobody attached, the Bridge answers the
  cursor-position and device-attribute queries itself, which is what a runner blocks on, so a runner that starts or
  keeps running detached does not hang. It has no screen model, so the cursor answer is row 1, column 1.

## Prompt delivery

`sendPrompt` reserves the operation before typing. The PTY helper reports the number of input bytes written to
the terminal master. Once the paste reaches the master, the Bridge waits 150 ms, checks control again and
sends Enter. `accepted` confirms both writes. It makes no claim about what the runner or model read.

Begin only at a clear prompt. The Bridge cannot detect an unsent draft already in the runner.
While a submission is pending, manual input returns 409 `prompt_in_progress`. The Bridge does not
save those keystrokes for later. Input resumes when submissions settle. Complete cursor, device
attribute, device status, keyboard, mode and color reports still pass through. Resize and stop remain available.

For each helper, [the input buffer](../../src/interactive/pty-host.py) takes at most 1 MiB before pausing
reads. [The Bridge](../../src/interactive/pty.ts) queues at most 4,096 writes and 5 MiB to the helper.
It returns `terminal_input_unavailable` when it cannot queue manual input. If the helper fails to confirm
a prompt write within 10 seconds, later acknowledgements cannot change the outcome.

The operation belongs to the exact process reference across detach, reattach and control changes. Use one
`operationId` per intended submission. Repeating the same command waits for any pending write and returns
`replayed` on success. Reusing the ID with changed material, including a new claim, returns `conflict`.
On an interrupted submission or missing write receipt the result is `unknown` with `retryable: true`.
Only the exact command is safe to retry. It returns the same unknown outcome without typing again.
Check the terminal before continuing. A new ID requests a new effect.

[The per-process queue](../../src/interactive/prompts.ts) holds up to 64 pending submissions and 4 MiB of
pending prompt text, including callers waiting on identical submissions. A full queue returns
`prompt_queue_full`. Retry only the same operation. The Bridge keeps only
digests and outcomes for up to 10,000 distinct submissions, separate from recent control and stop receipts.
At capacity it refuses new submissions with `prompt_limit` and still handles retries. If a partial paste
may be waiting on screen, `prompt_uncertain` prevents another automated prompt from submitting that text.
Manual terminal control and stop remain available.

## Detach and reattach

The runner and its terminal belong to the Bridge process, not to any HTTP connection.

- Detach: call `terminal/detach`, or drop the SSE connection. Either only removes that connection. The runner keeps
  running and its output keeps landing in the replay window.
- Reattach: `terminal/attach` again returns `status:"reattached"`, a new `connectionId` and `cursors`
  `{ earliest, latest }`. Then `GET .../terminal?connectionId=...`:
  - with `since` inside the window (inclusive, `earliest <= since <= latest + 1`): the exact frames from `since`, then
    live. Nothing lost, nothing repeated. The SSE `Last-Event-ID` header is honored as `since = id + 1`.
  - with no `since`: `ready`, then the retained output, then live. The Bridge keeps no screen model. It replays
    what the runner wrote and then makes the runner repaint, by resizing the terminal one row shorter and back
    250 ms later. The replay leaves out every query (a new terminal would answer an old question into the prompt)
    and every control string, such as a tmux passthrough or an inline image, which was written for the terminal
    attached at the time. A token is replayed whole or not at all.
  - with an evicted `since`: 410; the client reconnects without `since`.
- The Bridge retains the first 64 KiB of output, which sets the terminal's modes, and the last 4 MiB per session.
- Several connections may be attached at once; all receive output. Input order is arrival order.
- Stop: `DELETE` with a stop command sends SIGTERM to the runner's process group, once, and gives the runner 30 s
  to leave by itself. Only a runner still there after that gets SIGKILL. A runner can need the time: one took 9 s after
  a single turn, and a launcher around a runner removes the credential it handed over only if it is not killed.
  The request answers within 5 s: `stopped` when the runner has left, `stop_requested` while it is still leaving.
  The exit then shows as status `exited` with reason `stopped`, as the terminal stream's `exit` frame and as the
  observer's last event; a retry of the same stop answers `stopped` once it has. A runner that quits by itself is
  `exited` with reason `exited`.
- A Bridge restart ends its runners. On shutdown the Bridge tells each runner to leave and waits up to 3 s. A runner
  whose Bridge is gone, by shutdown or by a crash, gets SIGHUP from the terminal helper, as from a closed terminal,
  and SIGKILL only if it is still there 30 s later. v1 keeps sessions in memory: after a restart status is 404, which
  the provider reports as `unknown`. The runner's own session record survives and can be resumed with a new start.

## Observer stream

`GET .../events` is `text/event-stream` of `RuntimeEventEnvelope` (`runId`, `eventId`, `sequence`, `occurredAt?`,
`receivedAt`, `event`), `id: <sequence>`, replay with `since` (inclusive) or `Last-Event-ID`. `event` is a member of
the existing `StreamEvent` union and nothing else. The Bridge reads them from the runner's own session record with
`@tangle-network/harness-sessions` (the Claude Code project transcript, the Codex rollout, the Pi session file, the
OpenCode store). Terminal bytes are separate. A record requires the runner's own session ID. The Bridge session
name, cwd and creation time cannot identify that record, even when just one file exists. No native store paths
or `native.session.observed` events appear in this stream.

Claude Code and Pi accept a launch ID. The current bare Codex and OpenCode starts do not supply a verified
native ID to the observer. In that case the stream reports `observer-unavailable` once and the process exit
when it happens. Keep the PTY open for live activity. This preserves normal history and all terminal controls.

| What happened | Event |
|---|---|
| the user sends a prompt | `raw` with `event: { type:"user-message", messageId, text, at? }`; the canonical union has no user-message member |
| an assistant or reasoning message | `message.part.updated` with a `text` or `reasoning` part; `messageID` is the record's message id |
| a tool call starts | `message.part.updated` with a `tool` part, state `running`, `callID` from the record |
| a tool call ends | the same part id, state `completed` or `error` with output |
| one model call's tokens | `raw` with `event: { type:"usage", usage:{ inputTokens, outputTokens, ... }, usageMode:"delta", data }`, the shape the Bridge's retained sessions already emit. A call the provider refused emits none |
| a model call fails (a usage limit, an expired login) | `warning` with `code: "turn-error"` and the runner's message |
| no verified native ID, duplicate records, or an ID mismatch | `warning` with `code: "observer-unavailable"` |
| the runner has started | `status` `started`, then `started` with `detail: "waiting-for-input"` while it idles before its first turn |
| a turn begins | `status` `processing` |
| the runner waits for the user between turns | `status` `completed`, `detail: "waiting-for-input"` |
| the runner waits for the user inside a turn (a permission or question dialog) | `status` `processing`, `detail: "waiting-for-input"` |
| it resumes | `status` `processing` with no detail |
| the runner exits | last event: `status` `completed` (`detail: "exited"`), `failed` (`detail: "exited:<code>"`) or `cancelled` (`detail: "stopped"`) |

How a client learns "waiting for input": a `status` event whose `detail` is `waiting-for-input`. It holds until the
next `status` event. Between turns it is read from the record (the turn closed). Inside a turn it is derived: the
record shows an unresolved tool call or question and the terminal has written nothing for 3 seconds. That second
case is a best effort: a runner-native signal (Claude Code's Notification hook, Codex's notify program) needs
launch flags the Bridge does not set today.

Event ids are stable across replay: `eventId` derives from the record's own ids, so a journal dedupes by `eventId`.
Usage is per model call and additive (`usageMode: "delta"`).

## Limits

- The observer binds to the launch ID. After the runner starts a new record in the same
  terminal (`/clear`, `/new`), the terminal keeps working and the observer stays on the old record.
- Subagents are not reported as `child-task` events. Their tool calls appear as the parent's tool parts.
- A slash command the runner handles locally, with no model turn, writes no user message to most records, so the
  observer does not report it.
- Sessions live in the Bridge's memory. A Bridge restart ends them.
- The observer finds the runner's record through the Bridge's own environment (`HOME`, `CODEX_HOME`,
  `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `XDG_DATA_HOME`, `OPENCODE_DB`). A launcher
  that moves a record elsewhere can leave the terminal working without transcript updates.

Replay actual CLI records against the observer with
`pnpm exec tsx scripts/verify-interactive-records.ts`. The verifier checks the captured file digests, including
two Pi sessions from the same directory. Pass a local copy of the SDK's `packages/harness-sessions/test/fixtures`
directory as its first argument for offline use. The proof exercises exact record lookup, replay, missing and
contradictory evidence. It makes no model calls.
