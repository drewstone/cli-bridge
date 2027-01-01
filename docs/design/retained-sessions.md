# Retained sessions and native interactions

Status: implemented for the Pi, Claude Code, Kimi Code and Codex native backends, with the generic one-shot durable contract exposed for ready non-native routes.

This surface keeps one native CLI process behind a durable bridge session.

The bridge stores the session identity, run admission, normalized events, interaction requests, and replay cursor.

The caller can disconnect and reconnect without starting a second native process.

## Capability admission

Call `GET /v1/capabilities?model=<exact-model>` before choosing a retained or one-shot durable route.

The bridge runs the backend health check through the real executor path.

The backend must publish valid Agent Interface 0.54 capabilities.

The bridge advertises retained sessions only when the backend proves all of these properties:

- native session creation and continuation;
- live output, replay, detach, and turn idempotency;
- exact run identity and event identity;
- cancellation idempotency;
- an atomic native context boundary;
- request idempotency at that boundary;
- replayable interactions and response idempotency, when the CLI asks for any.

Native retained sessions remain limited to backends that prove the complete contract above.

For a ready non-native backend, the bridge returns one canonical generic capability document.

That document describes the durable one-shot chat protocol: live output, replay, detach, reconnect, session continuation through the legacy session store, exact run identity, result and event identity, cancellation idempotency, profile forwarding, usage, placement, and lifecycle observation.

It does not claim native continuation or native interactions, and `POST /v1/sessions` still returns `501 capability_denied` for that backend.

The bridge returns `501 capability_denied` for an unready native-session request instead of starting an untracked process.

## Generic one-shot durable coordinates

The one-shot `POST /v1/chat/completions` route accepts optional exact coordinate fields: `provider`, `environment_id`, `session_id`, `execution_id`, and `run_id`.

The three provider fields are all-or-none.

Provider, environment, session, and execution coordinates use the Agent Interface identifier limit of 512 characters.

The durable `run_id` remains a separate HTTP route identifier limited to 128 characters.

An exact request must also carry an explicit run id and session id through the body or accepted headers.

Conflicting body and header aliases fail with `400` before session or run admission.

When exact coordinates are supplied, the bridge persists them unchanged instead of substituting the backend name, `ENVIRONMENT_ID`, or generated run values.

Every run snapshot and control or replay response exposes the same six fields: run id, request digest, provider, environment id, session id, and execution id.

The response headers are `X-Run-Id`, `X-Run-Request-Digest`, `X-Run-Provider`, `X-Run-Environment-Id`, `X-Run-Session-Id`, and `X-Run-Execution-Id`.

## Session and run surface

The retained routes are:

- `POST /v1/sessions` creates a caller-owned session.
- `GET /v1/sessions` lists retained and legacy sessions. `session_id` plus `backend` reads one exact legacy mapping. Its optional `metadata.effective_native_store` binds the actual host-readable Codex home and native session ID to the producing run and request digest; it contains no credential or environment values. Native conversation readers use that binding, while `/events` remains the durable normalized event stream.
- `GET /v1/sessions/:id` reads the durable session view.
- `POST /v1/sessions/:id/turns` starts one idempotent turn.
- `POST /v1/sessions/:id/continue` performs one Agent Interface native continuation.
- `POST /v1/sessions/:id/continue?return=admission` returns exact control after durable admission.
- `GET /v1/sessions/:id/events` replays normalized session events.
- `GET /v1/sessions/:id/status` reads the current status.
- `POST /v1/sessions/:id/steer` sends a mid-turn message when the backend advertises steering.
- `POST /v1/runs/:id/cancel` cancels one exact admitted run.
- `POST /v1/sessions/:id/close` closes the native process and owned files.
- `GET /v1/runs/:runId` reads a live or retained run snapshot.
- `GET /v1/runs/:runId/events` replays a live or retained run event stream.

Every retained turn requires caller-owned `run_id` and `execution_id` values.

The bridge binds both values to the normalized request digest before native startup.

The durable session view's `context_boundary` field returns the exact stored `NativeContextBoundaryProof`.

A turn the runner ended with an error, such as a usage limit, leaves its process and session open.
The run stays `error`, and the bridge records the boundary it observed for that run, so the next turn continues the session with its memory.
When the runner exits or is stopped inside a turn, or the turn is cancelled, the bridge ends its process and records where the run left the session.
Claude Code and Codex keep their own history on disk, so the next turn starts a new process that reopens the session by id, with its memory and with the interrupted turn as far as it got.
When the runner dies inside a turn it had begun to answer, the bridge ends every command it had started, waits 2 seconds, starts it again, and asks it to check its last step and carry on (`src/sessions/retained/runner-restart.ts`).
The run goes on under the same id, with a `runner_restarted` warning event, up to three times in one turn, and each wait is twice the one before.
A turn that still ends that way fails, the bridge records where it left the session, and the next turn reopens it there.
When something the runner had started is not proven gone, the runner is not started again: the turn fails, says so, and the session is kept.
The new process starts only once the old one and everything it started are proven gone, so one session never has two.
Until then a turn on a failed or idle session is refused with `active_run`, and the bridge keeps trying to end what is left.
A host where the bridge cannot make a cgroup has one case without that proof: the runner and the parent the bridge keeps above it (`src/executors/parented-command.ts`) were both killed from outside. The turn then fails and says so. The next message starts the runner, and its turn says once, with a `runner_killed_outside` warning event, that commands of the old one may still be running.
The cancelled run stays `cancelled`; its session is `idle`.
The policy that answers its prompts is resolved again for each turn, so a session without `unattended-allow` does not gain it by being reopened.
The same holds when an idle runner exits, or the bridge restarts between turns.
It also holds when the bridge ends an idle runner because a spawn or a turn waits for its executor slot (`src/executors/idle-places.ts`).
The longest idle runner goes first. The session keeps its record and stays `idle`, and its next turn reopens it with the tools and the confinement its first turn gave it.
A turn or a close that arrives while the process is being ended waits until it is gone.
A runner is left alone while a turn or a session control holds its session, while a command or subagent it started still runs, when its harness cannot continue a session by id, and when the bridge captures its turns' native evidence, which a reopened session has not got.
Permissions the user granted for the rest of the session live in the runner, so a reopened session asks again. A fork, a compaction or a control change needs a live runner, so it is refused until the next turn has started one.
Every later turn is refused when a cancel could not prove the old process gone, when the runner had not answered anything in the session yet, when it no longer has the session, and for a runner that cannot continue a session by id.
The session is then `unknown`, or `cancelled` when its turn was cancelled.
A cancelled run whose old process is not proven gone ends `unknown`, and the cancellation is acknowledged as `unknown`, so no caller takes it for a stop it can build on.

## Native continuation

The continuation route accepts `{ request, turn }` using the pinned Agent Interface schemas.

The bridge validates the turn digest and request digest before it admits the operation.

The request's `run` and `expectedBoundary` must identify the current stored run exactly.

The route records a pending operation before dispatch and uses the existing per-session turn lane.

The internal continuation run id is a fixed-size digest of the operation id, so the maximum valid operation id cannot overflow Agent Interface limits.

The `return=admission` mode returns `202` only after the boundary and new run identity are durable.

The Bridge advertises `nativeContinuation.admissionControl` only when it guarantees this response.

Its response contains `phase: admitted`, the observed source boundary, and the exact new control reference.

The caller can use that reference for status, event replay, interaction response, or cancellation while output is active.

Repeating the same continuation without `return=admission` waits for the original terminal result.

Repeating the admission request returns the same identity and does not dispatch another turn.

That lane repeats the boundary comparison before provider startup and observes the native source boundary while the handoff lock is held.

An accepted acknowledgement reports that fresh observation with the source run coordinates.

The bridge never reports the caller's expected proof as if it were a new provider observation.

The acknowledgement includes the exact `AgentTurnResult` and `AgentExactRunControlRef` produced by the retained run.

The same caller, operation id, and request digest replay the stored result without another native turn.

A changed request, different caller, session binding, run binding, or digest returns `conflict` without dispatch.

The route returns `boundary_mismatch`, `unverified`, `unknown_session`, and `transport_failure` as typed Agent Interface acknowledgements.

If the bridge restarts with a pending operation and no durable terminal run, it records `unknown_session` and never repeats the turn.

The pending record stores the fresh source boundary before native run claim, so a durable terminal run can replay successfully after a settle-window crash.

Each turn can request canonical interaction kinds through its `interactions` record.

The bridge admits only kinds advertised by the selected backend.

The normalized interaction posture is part of the run request digest.

A retry cannot widen or change that posture under the same run identity.

The digest also includes the exact provider and environment coordinates accepted by the turn parser.

An unrequested interaction fails closed instead of pausing an unattended run.

Session metadata does not store a second interaction policy.

The existing one-shot run replay and cancel routes remain in place.

The one-shot chat route parses the shared `interactions` and `interaction_policy` fields for wire compatibility.

It rejects a non-empty interaction posture or policy before durable admission because one-shot chat has no response-bound native interaction channel.

Retry-safe one-shot cancellation must repeat the exact provider, environment, session, execution, run, and request-digest coordinates returned by the run snapshot.

## Canonical retained request fields

The session creation wire shape owns `id` or `session_id`, `model`, `cwd`, `mode`, `interaction_policy`, `agent_profile`, `mcp`, `metadata`, `execution`, `env`, `context`, and `provider_options`.

The retained turn wire shape owns `message` or `parts`, `turn_id`, `execution_id`, `run_id`, `provider`, `environment_id`, `interactions`, `context`, `provider_options`, `metadata`, `execution`, and `env`.

A retained turn `message` accepts at most 262,144 characters, so a long model prompt can retain its exact text.

Each text part and other bounded string still accepts at most 16,384 characters, and the entire HTTP body remains capped at 1 MiB.

Canonical raw provider events use Agent Interface's 1 MiB serialized JSON content bound.
This preserves long provider message echoes in the retained event log while keeping finite JSON and structural limits.
A tool's error, output or arguments, or a raw frame that does not fit the contract is cut where the event is numbered (`src/runs/fit-event.ts`): it keeps its start and end and says how long it was, and the run goes on. A tool's arguments are cut only when the event does not fit without that. Text or reasoning longer than an event goes on in a further part, so none of it is cut.

The `parts` union accepts strict `text`, `file`, and `image` records with bounded `filename`, `mediaType`, `url`, `path`, and `content` fields where the part type permits them.

The SDK `CliBridgeProviderOptions.defaultExecution` field maps to the retained `execution` field.

The retained contract rejects the literal `defaultExecution` field because it is not a canonical Bridge field.

The SDK `environmentInput.metadata`, `turn.context`, and `turn.providerOptions` values map to the canonical `metadata`, `context`, and `provider_options` fields.

The legacy `/v1/chat/completions` session record persists the exact selected `model`, `agent_profile`, `execution`, `env`, `mcp`, `context`, `provider_options`, and `request_metadata` values.

The selected `model` must already be the exact Bridge model coordinate such as `pi/<provider>/<model>`.

The Bridge does not infer a model from an AgentProfile after restart.

Unsupported retained fields fail closed instead of being silently dropped.

Retained open records reject credential-bearing keys recursively, including nested metadata, context, provider options, and MCP metadata.

Typed AgentProfile configuration and typed MCP environment or header values use the Agent Interface parser.

Typed secret references survive durable storage and restart, while raw credential-like values fail closed.

Retained request environment rejects credential-bearing names and Bridge-owned process controls before child-process injection.

The retained fallback does not change the current-main behavior for a terminal unknown run.

The data-directory and port lock records bind ownership to a platform process start identity as well as the pid.

Linux uses `/proc`, macOS uses `ps`, and Windows uses PowerShell to read that identity.

macOS currently uses `ps -o lstart=` because this package has no libproc binding or native FFI dependency.

Node's standard library exposes no `proc_pidinfo` call, so this repository has no safe native path to that value.

That output has one-second granularity, so every start in one half-open one-second interval has the same identity.

The residual false-live case therefore requires PID reuse within that interval, which this implementation cannot distinguish.

Decoding `sysctl -b kern.proc.pid.<pid>` is intentionally not used because its `kinfo_proc` bytes are not the public `proc_bsdinfo` layout.

A pid-only legacy record is blocked when its process is live and reclaimed only after the liveness check proves it is dead.

The released Agent Interface dependency provides `isCredentialBearingProfileConfigName` from `profile-schema` and `isRuntimeProcessControlEnvironmentName` from `profile-security`.

These exports are provided by `@tangle-network/agent-interface` 2.12.0.

Bridge pins `@tangle-network/agent-interface` 2.12.0 and `@tangle-network/agent-profile-materialize` 0.19.2.

The Bridge keeps only its five Pi-owned child-process control names locally because Agent Interface does not own Pi environment injection.

## Interaction response binding

Native events become the canonical `InteractionRequest` type from `@tangle-network/agent-interface`.

The request includes its own `requestDigest`.

The response route is `POST /v1/runs/:runId/interactions/:interactionId/respond`.

The caller sends one `InteractionResponseCommand` with an `operationId`.

The bridge validates the command digest over the exact binding and response.

The binding must match all of these values:

- the URL run id;
- the URL interaction id;
- the provider coordinate sent by the SDK;
- the environment coordinate sent by the SDK;
- the retained session id;
- the admitted execution id;
- the interaction request digest.

The bridge also checks the durable retained-run admission and the live native session before forwarding the response.

Pi permission requests expose one required `select` grant field and no feedback field.

The response scope is the current interaction only.

The same operation id and bytes replay the stored acknowledgement.

The same operation id with different bytes returns a conflict.

The response reaches the native process only after every identity check passes.

No response is synthesized when the native session lacks an exact interaction adapter.

## Pi native implementation

Pi runs in its documented JSONL RPC mode.

The bridge reuses the current Pi profile, MCP, inference transport, jail, and session-file materializers.

The native session adapter owns prompt, steer, abort, state-boundary, response, close, and cleanup operations.

Pi permission prompts use a request-scoped extension marker.

The bridge emits an interaction event only for an instrumented Pi permission request.

The response path waits for the matching native notification marker before acknowledging the response.

Unrelated Pi output does not count as permission progress.

The first retained turn creates the exact Pi session file before spawning the child.

Later turns resume that same provider session id.

Private roots record device and inode identity before cleanup.

Cleanup refuses a replaced root and schedules retries through the shared process-tree cleanup helper.

The native lease is released only once termination is proven.

Real host Pi retained sessions require an enforced Linux filesystem jail with bubblewrap.

Docker Pi retained sessions remain unavailable because the bridge-owned loopback inference transport is not reachable from the Docker network namespace.

The bridge does not fall back to mounted provider credentials.

Pi maps only `AgentProfile.model.maxTotalOutputTokens` to the native catalog `maxTokens` cap.

Pi rejects `maxVisibleOutputTokens` and `maxReasoningTokens` because its selected runner cannot enforce those ceilings independently.

`reasoningEffort` remains a quality control and never acts as a numeric reasoning-token limit.

`AgentProfile.model.metadata` is not a Pi token authority, and `metadata.maxTokens` is rejected.

## Which model answered

A turn names each model its runner says answered, once, as a raw event with `provider_models`; the run's result collects them.
Claude's is on each of its own model calls' records, Pi's is its `responseModel`, and OpenCode's is on each step. Codex's is a `model/rerouted` notification, or the line its core logs when the response's header confirms the requested model.
A subagent's model is not the run's. An ACP agent's usage record carries token counts and no model, and Exo's model is not known to be the provider's answer, so their turns name none.

## Prime native implementation

One `prime-agent --mode rpc` serves every turn of a session, launched as a one-shot prime turn is: the same per-session HOME and agent dir, materialized `models.json`, MCP `settings.json`, profile flags and env allowlist, with stdin held open.
prime's rpc mode is Pi's, so the Pi session adapter drives it; a steer is the rpc `steer` command, which prime applies after the running tool call.
prime 0.10 ends a prompt at `agent_end` and prints no `agent_settled`, so a turn settles at an `agent_end` after which `get_state` reports the session neither streaming nor compacting.
prime asks no permission, so it declares no interactions and a turn that requests one is refused.

## Claude Code native implementation

One `claude --print --input-format stream-json --replay-user-messages --permission-prompt-tool stdio` process serves every turn of a session with stdin held open; like Pi, every tool asks the caller, and a turn that does not admit `permission` has each prompt denied.

`AskUserQuestion` is published as a `question` interaction and `ExitPlanMode` as a `plan` interaction after a `plan.submitted` event; the caller's answers go back in the tool input Claude reads (`updatedInput.answers`), and a rejected plan's feedback is the denial message. `provider_options.permissionMode: "plan"` sends `set_permission_mode` before the turn's message and restores the replaced mode before the next ordinary turn. An image part inside the workspace is added to the user message as a base64 image block.

Claude's `system` task lines (`task_started`, `task_progress`, `task_updated`, `task_notification`) become `child-task` events keyed by `task_id`; the task state belongs to the session, because a background subagent can end in a later turn. `assistant` and `user` lines under a task's `parent_tool_use_id` stay raw. `GET /v1/sessions/:id/commands` answers from the `initialize` control request of a short-lived process started with the session's flags and no profile or MCP set.

A steer is `accepted` once Claude reports `command_lifecycle` `queued`; when Claude applies it the run's events carry a raw `{ type: 'steer', operationId, state: 'applied' }`. A turn settles at the first `result` before which all its messages had started.

## Kimi Code native implementation

One `kimi web` (Kimi's local server, the Kimi Agent Protocol) serves every turn of a session.
A jailed process has its own network namespace, so `src/backends/kimi-kap-stdio.mjs` runs inside the jail beside the server, holds its bearer token, and carries its HTTP calls and WebSocket frames over stdio.
Kimi Code 2.7 announces the server as one JSON line under `--json`, with an ephemeral token; 2.6 has no `--json` and prints a banner whose Local URL carries its persistent token. The shim reads the CLI's `web --help` and speaks whichever it offers.
The session is created with `POST /api/v1/sessions`, naming its workspace as `metadata.cwd`, which both versions read (or continued with `POST /api/v1/sessions/{id}/profile`; an unknown id is refused) in Kimi's `manual` permission mode, so every approval reaches the Bridge and is answered by the turn's interaction policy; a Kimi question is dismissed.
The profile prompt is Kimi's project agent and the profile's MCP servers are the workspace's `.kimi-code/mcp.json`, trusted exactly when the Bridge mounted it, as on the one-shot path.

A steer is `POST /api/v1/sessions/{id}/steer`; Kimi holds it until the next safe injection point, after the running tool call, and the steer is `accepted` when Kimi takes it. Kimi may end its current turn there and open a continuation turn whose opener is the steer; the run's events carry a raw `{ type: 'steer', operationId, state: 'applied' }` when its `user_message` item appears. A Bridge turn settles at the first Kimi `turn.ended` after which no Kimi turn runs and no submitted prompt or steer is still unstarted.
`kimi acp` cannot steer: a second `session/prompt` during a turn answers `turn.agent_busy` (Kimi Code 2.7.3).

## Codex native implementation

One `codex app-server --listen stdio://` (Codex's JSON-RPC server) serves every turn of a session, launched as a one-shot `codex exec` turn is: the same jail and access-only auth seed, profile workspace, per-session `CODEX_HOME` holding the profile's MCP servers, `CODEX_TANGLE_ROUTER_URL` route and subscription admission (`src/backends/codex.ts` `launch`).
The thread is started with `thread/start` (or continued with `thread/resume`; an unknown id is refused) with sandbox `danger-full-access`, because the Bridge's jail is the boundary as it is for `--dangerously-bypass-approvals-and-sandbox`, and approval policy `untrusted`, so a command approval, a file-change approval and an MCP tool-call approval (Codex asks that one as an `mcpServer/elicitation/request`) each reach the Bridge and are answered by the turn's interaction policy; an MCP server's own elicitation form is declined.

A steer is `turn/steer` with the running turn as `expectedTurnId`; Codex accepts it at once and applies it at its next model call, after the running tool call, as a `userMessage` item of the same turn whose `clientId` is the steer's `clientUserMessageId`, when the run's events carry a raw `{ type: 'steer', operationId, state: 'applied' }`. A Bridge turn settles at that turn's `turn/completed`. Measured on Codex 0.169.0.
On a host whose Codex login is a file-backed subscription, each turn of an unconfined session refreshes a token that would expire during it, one process at a time, and holds nothing while it runs or idles; a jailed session's access-only seed is checked against the first turn's deadline only.

The server is initialized with `experimentalApi`, which Codex 0.177.4 needs for collaboration modes and the question request; command approvals are the same request with and without it. `provider_options.permissionMode: "plan"` is `collaborationMode` on `turn/start`. The thread keeps a mode until a turn names another, so a turn names it only when it differs from the thread's, and the next ordinary turn names `default`. In plan mode Codex's `item/tool/requestUserInput` is a `question` interaction answered under each question's id. A `plan` item is a `plan.submitted` event. Codex ends the planning turn there and asks nothing, so the session holds the run open on a request of its own and the caller's decision starts the next Codex turn inside the same run: `Implement the plan.` outside plan mode for an approval, the feedback text in plan mode for a rejection that carries some. An image part is a `localImage` input item.

The command list is `skills/list` for the session's working directory plus `compact`, which the Bridge maps to `thread/compact/start`; Codex's app-server has no list of its terminal's slash commands and no call that runs one. The session's live app-server answers the list. A second process is used only when no runner is alive. A turn whose text is `/skill args` carries a `skill` input item beside the text `$skill args`, which is what Codex's terminal sends. A sub-agent is a Codex thread of its own on the same connection. The parent thread reports it with `subAgentActivity` items, or with `collabAgentToolCall` items naming the child's thread when the model was offered the older tool family (Codex picks the family by model). Both become `child-task` events, with the child thread's `turn/started` and `turn/completed` as `running` and the terminal status. An approval a sub-agent asks for names the child's thread; the session answers it as it answers its own, and every other line of a child thread is dropped.

## Gemini CLI native implementation

One `gemini --acp` (Gemini CLI's Agent Client Protocol server) serves every turn of a session, launched as a one-shot `gemini --prompt` turn is: the same model, profile workspace, environment and subscription admission (`src/backends/gemini.ts` `startNativeSession`).
The session is created with `session/new` (or continued with `session/load`), and the turn's MCP servers go inline in that request, so none is written to the workspace.
No approval mode is passed: Gemini asks `session/request_permission` for each tool call, which reaches the Bridge and is answered by the turn's interaction policy.
Gemini's message chunks carry no `messageId`, so a turn's text is one part.

A steer is a second `session/prompt`. Gemini has no way to add guidance to a running prompt, so the steer interrupts it: the running tool call is aborted and reported `failed` ("Tool call aborted"), the first prompt is answered `stopReason: cancelled`, and Gemini answers the steer in the same session with the earlier turns still in its history.
This differs from every harness above, which applies a steer after the running tool call; a caller that needs the tool call to finish must wait for it before steering Gemini.
The steer is `accepted` when Gemini answers the prompt it replaced, when the run's events carry a raw `{ type: 'steer', operationId, state: 'applied' }`; the Bridge turn settles at the answer to its last prompt, and reports that prompt's usage.
Measured on Gemini CLI 0.68.0.

Gemini reads a Gemini API route from `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`, which the Bridge passes to it on both paths, and with a key it needs `security.auth.selectedType: gemini-api-key` in the user's `~/.gemini/settings.json`.

In a folder Gemini does not trust, a one-shot run exits 55 before any request, and an ACP session ignores GEMINI.md and the MCP servers of `session/new`.
The Bridge passes `--skip-trust` on both paths, which runs them with the requested approval mode, GEMINI.md and those servers while Gemini still ignores the workspace's project settings (`<cwd>/.gemini/settings.json`).
It sets `GEMINI_CLI_TRUST_WORKSPACE=true`, which makes Gemini read those settings, exactly when it wrote project configuration into the workspace: a profile, or a one-shot turn's MCP servers.
A workspace's own project settings are otherwise not loaded, and the Bridge's own environment cannot state the trust; an operator who trusts every workspace says so in Gemini's user settings.

## Copilot CLI, Qwen Code, Grok CLI and DeepSeek Harness native implementation

Each is an ACP agent on `AcpBackend` (`src/backends/acp.ts`), with its launch, MCP, usage and steer rules in `src/backends/acp-agents.ts`. The model id is the harness id (`github-copilot`, `qwen-code`, `grok`, `deepseek-harness`) or the Bridge's key for it (`copilot`, `qwen`, `dsh`); each runs the model its own configuration names.
A one-shot turn runs the agent in its own unattended mode (`--allow-all`, `--approval-mode yolo`, Grok's `session/new` `_meta.yoloMode`), because it has no interaction policy to answer a permission request; a retained session runs without it, so each tool call asks `session/request_permission` and the turn's interaction policy answers it.
A registry row's launch variables are the Sandbox's box setup. On the Bridge host only those that turn off the agent's own telemetry or self-update are applied, with Qwen's switch that loads the session's MCP servers before it answers (`COPILOT_AUTO_UPDATE`, `DSH_TELEMETRY_MODE`, `GOOSE_TELEMETRY_OFF`, `QWEN_CODE_LEGACY_MCP_BLOCKING`); the operator's environment and the user's own CLI configuration and login decide the provider route, keyring and folder trust, and the row's native variable names pass the operator's own values. `GROK_FOLDER_TRUST` is never passed, even from the operator's environment: it turns Grok's folder-trust gate off, which would load a caller-named workspace's own MCP servers and hooks with no ask.
goose runs its retained sessions with `GOOSE_MODE=approve`, so its tool calls ask over ACP and the session's policy answers them; its one-shot turns keep the user's configured mode. Its sessions claim no interaction kinds until a calibrated run measures its asks.

- Copilot CLI ignores `mcpServers` in `session/new`, so the Bridge writes the turn's MCP servers to a private file it names with `--additional-mcp-config @<file>`. Its prompt result's usage totals every prompt the process has answered; a retained turn reports what its prompt added. A steer is a second `session/prompt`, as for Gemini.
- Qwen Code discovers MCP servers in the background after `session/new`; the Bridge sets `QWEN_CODE_LEGACY_MCP_BLOCKING=1`, so the session opens with their tools listed. It reports each model call's usage on a message chunk's `_meta.usage`, which the Bridge sums. A steer is a second `session/prompt`, as for Gemini.
- Grok CLI reports usage in its prompt result's `_meta.usage`. A second `session/prompt` waits behind the running one, so a steer sends `session/cancel` first: Grok answers the running prompt `cancelled` and answers the steer in the same session. Its model reaches MCP tools only through Grok's own `use_tool` tool, by `<server>__<tool>`.
- DeepSeek Harness runs its `acp` profile (`dsh --profile acp`), with its provider route and model from a profile patch such as `~/.dsh/cordis.patch.yml`. It refuses a second `session/prompt` while one is in flight, so a steer sends `session/cancel`, waits for the `cancelled` answer, then prompts; Grok's steer takes the same path. It reports context occupancy only (`usage_update`), so its turns carry no token usage. The Bridge sets `DSH_TELEMETRY_MODE=DISABLED`.

Measured on Copilot CLI 1.0.113, Qwen Code 0.28.0, Grok CLI 1.0.88 and DeepSeek Harness 0.2.2-rc.1.

## Factory Droid: its streamed JSON-RPC mode

Droid's native session is `droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc` (the `droid-jsonrpc` wire of its registry row, run by `src/backends/wire-backend.ts`); its ACP mode refuses `session/new` without a Factory login, and this mode needs none. A retained session holds one such process; a chat turn runs one for its one message. The model id is `factory-droids` (or `droid`), optionally followed by `/<model>`, where the model is one Droid's settings name (`custom:<id>` for a custom model).

- The session request carries the turn's MCP servers: `droid.initialize_session` for a new session and `droid.load_session` for one a later turn or process continues. Droid's own `~/.factory/mcp.json` is never rewritten.
- Droid replaces a model it does not have with another one and a notice, so the Bridge compares the session's model with the one asked for and refuses the turn (`not_configured`) on a difference.
- An unnamed session titles itself with a model call that Droid counts in the turn's usage; the Bridge names each session it creates, so a turn's usage is its own model calls (`agent_turn_completed.tokenUsage`).
- A steer is a message added while the turn runs (`queuePlacement: end_of_turn`): Droid queues it and applies it after the running tool call, inside the same turn. A cancel sends `droid.interrupt_session`, then stops the process.
- Droid runs with `--skip-permissions-unsafe` and asks the Bridge nothing; it offers MCP tools to its model through its `ToolSearch` tool, which no setting turns off.

Measured on Droid 1.13.0 and 1.21.0.

## Exo: its HTTP service

Exo's native session is `exo run <agent file> --serve --bind 127.0.0.1:0` (`src/backends/exo-serve-session.ts`): one process serves one agent and holds one thread, read from the thread's event stream. A retained session holds one such process; a chat turn runs one for its one message. The model id is `exo`, optionally followed by `/<model>`; without one the Bridge runs `EXO_MODEL`.

- Exo runs one service per state root, so each Bridge session has its own root under `$EXO_HOME/bridge-sessions/`, which keeps its thread for a later process; a turn outside a session gets a root of its own, removed after it.
- The root's agent definition names the model, the route `EXO_MODEL_BASE_URL` and a vault credential holding `EXO_MODEL_API_KEY` while the process runs. Exo takes MCP servers by URL only, so the Bridge serves the turn's stdio servers by URL (`src/backends/mcp-url-relay.ts`), with the same URLs for every process of a session: Exo refuses a thread whose MCP destinations changed.
- `--serve` takes no `--sandbox` or `--mount`, so the Bridge creates the thread with a local-process environment on the workspace; without it, Exo's tools run in its default VM sandbox.
- A steer is a turn sent with `attention: interrupt`: Exo cancels the running turn at once and runs the steer next, and the Bridge turn ends with the steer's turn. A cancel is Exo's turn cancel, then the process stops.
- Usage is each model call's `usage` in the thread's `messages` events; the prompt count includes its cached part.

Measured on Exo 0.1.0-unstable-2026-11-17.

## nanocode: a one-shot agent

nanocode has no retained native session. Each turn is one process on `OneShotBackend` (`src/backends/one-shot.ts`), and a later turn of the same `session_id` resumes the native session the previous one named (`-r`). Its launch, session and usage rules are in `src/backends/one-shot-agents.ts`. The model id is `nanocode`, optionally followed by `/<model>`.

- `nc exec` reads no MCP server configuration, so a turn with MCP servers is refused. Its usage is read from its OpenTelemetry trace export.

## MCP and ACP boundary

The generic MCP implementation belongs to `@tangle-network/sdk-provider-cli-base`.

Its source exports `InteractionMcpServer`, `McpInteractionSupport`, `InteractionBroker`, and `InteractionHttpBridge`.

The bridge does not copy those classes or define replacement interaction contracts.

The live npm registry returned `404` for `@tangle-network/sdk-provider-cli-base` on 2026-08-15.

The currently published profile-materialize package 0.16.0 declares an Interface peer range of `^1.0.0`.

The bridge uses the released Interface 1.3.0 package without a local package link.

Generic MCP interaction capability stays unadvertised until ADC publishes a compatible release and the bridge composes it through the existing profile and MCP materialization path.

ACP remains a one-shot backend in this branch.

It is not a retained-session backend and does not appear in retained capability discovery.

ACP permission requests now fail closed because the one-shot client cannot bind a user response to a retained run.

Replacing that behavior requires a published ACP-native response adapter and an end-to-end test of request, response, replay, retry, and failure states.

Retained Pi responses are at-most-once across process loss.

After native delivery may have applied and then throws, the durable ledger records an interaction-level `effect_unknown` tombstone.

Every later operation id for that interaction returns a non-retryable transport failure without invoking the native process again.

An interrupted response is never sent again unless a future provider supplies a durable effect receipt.

## Proof commands

The focused retained proof is:

```text
pnpm exec vitest run tests/retained-sessions.test.ts -t 'native continuation|native boundary|completed native continuation|pending native continuation'
pnpm exec vitest run tests/retained-sessions.test.ts tests/pi-native.test.ts --reporter dot
pnpm exec vitest run tests/single-instance.test.ts --reporter dot
```

The current-main regression proof is:

```text
pnpm typecheck
pnpm exec vitest run tests/durable-runs.test.ts --reporter dot
pnpm exec vitest run tests/smoke.test.ts --reporter dot
pnpm exec vitest run tests/pi-backend.test.ts --reporter dot
pnpm exec vitest run tests/probe-request-path.test.ts --reporter dot
```

The Pi native suite uses real Python JSONL child processes.

The full retained suite also covers lost responses, restart loss, replay expiry, exact interaction binding, concurrent response and cancellation, terminal persistence failures, and cleanup retry.
