/**
 * `codex exec --json` stdout recorded from codex-cli 0.172.0 (model gpt-6.2-astra), verbatim, one string per line.
 *
 * In each turn the agent wrote a commentary message, made one tool call, then wrote its final message. In the first
 * two the native rollout records the call (a `custom_tool_call` named `exec`, plus an `ImageView` item for the image),
 * but the JSONL stream reports neither: only the two `agent_message` items reach stdout, with no event between them.
 */

/** A Tangle graph node's turn (2026-11-29, run 6cf9448a): `exec` called `tools.view_image` on a PNG. */
export const CODEX_EXEC_IMAGE_VIEW_TURN = [
  "{\"type\":\"thread.started\",\"thread_id\":\"01a22a1e-b77c-71b1-b73f-042238c19927\"}",
  "{\"type\":\"turn.started\"}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_0\",\"type\":\"agent_message\",\"text\":\"I’ll open the image in the viewer and transcribe each row from left to right, marking uncertain codes as `unreadable`.\"}}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_1\",\"type\":\"agent_message\",\"text\":\"{\\n  \\\"codes\\\": [\\n    {\\\"size\\\":\\\"8px\\\",\\\"col\\\":1,\\\"code\\\":\\\"unreadable\\\"},\\n    {\\\"size\\\":\\\"8px\\\",\\\"col\\\":2,\\\"code\\\":\\\"WKA-NPA\\\"},\\n    {\\\"size\\\":\\\"8px\\\",\\\"col\\\":3,\\\"code\\\":\\\"MMJ-MTC\\\"},\\n    {\\\"size\\\":\\\"10px\\\",\\\"col\\\":1,\\\"code\\\":\\\"V74-YHU\\\"},\\n    {\\\"size\\\":\\\"10px\\\",\\\"col\\\":2,\\\"code\\\":\\\"HK6-WVR\\\"},\\n    {\\\"size\\\":\\\"10px\\\",\\\"col\\\":3,\\\"code\\\":\\\"3NA-J4D\\\"},\\n    {\\\"size\\\":\\\"12px\\\",\\\"col\\\":1,\\\"code\\\":\\\"XKC-FHR\\\"},\\n    {\\\"size\\\":\\\"12px\\\",\\\"col\\\":2,\\\"code\\\":\\\"KMC-4HW\\\"},\\n    {\\\"size\\\":\\\"12px\\\",\\\"col\\\":3,\\\"code\\\":\\\"XUY-TPX\\\"},\\n    {\\\"size\\\":\\\"14px\\\",\\\"col\\\":1,\\\"code\\\":\\\"JNC-YJY\\\"},\\n    {\\\"size\\\":\\\"14px\\\",\\\"col\\\":2,\\\"code\\\":\\\"YFX-9WK\\\"},\\n    {\\\"size\\\":\\\"14px\\\",\\\"col\\\":3,\\\"code\\\":\\\"TU6-E4D\\\"},\\n    {\\\"size\\\":\\\"18px\\\",\\\"col\\\":1,\\\"code\\\":\\\"WDV-HPT\\\"},\\n    {\\\"size\\\":\\\"18px\\\",\\\"col\\\":2,\\\"code\\\":\\\"NPD-FDT\\\"},\\n    {\\\"size\\\":\\\"18px\\\",\\\"col\\\":3,\\\"code\\\":\\\"MCT-CKN\\\"},\\n    {\\\"size\\\":\\\"24px\\\",\\\"col\\\":1,\\\"code\\\":\\\"WC7-WXN\\\"},\\n    {\\\"size\\\":\\\"24px\\\",\\\"col\\\":2,\\\"code\\\":\\\"T9J-FM4\\\"},\\n    {\\\"size\\\":\\\"24px\\\",\\\"col\\\":3,\\\"code\\\":\\\"7PE-6HX\\\"}\\n  ],\\n  \\\"seen\\\": \\\"Opened probe.png directly in the image viewer and read the full 1600 × 900 image.\\\"\\n}\"}}",
  "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":49683,\"cached_input_tokens\":46208,\"cache_write_input_tokens\":0,\"output_tokens\":599,\"reasoning_output_tokens\":122}}",
]

/** A code-mode `exec` call that runs no nested tool (`text(String(6*7))`), recorded the same day. */
export const CODEX_EXEC_BARE_CODE_MODE_TURN = [
  "{\"type\":\"thread.started\",\"thread_id\":\"01a22a31-c708-7820-b781-e06a8f39e2d7\"}",
  "{\"type\":\"turn.started\"}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_0\",\"type\":\"agent_message\",\"text\":\"I’ll calculate six times seven and return the result as JSON.\"}}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_1\",\"type\":\"agent_message\",\"text\":\"{\\\"answer\\\":42}\"}}",
  "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":43033,\"cached_input_tokens\":35328,\"cache_write_input_tokens\":0,\"output_tokens\":46,\"reasoning_output_tokens\":0}}",
]

/** A shell command, which the stream does report, as a `command_execution` item; recorded the same day. */
export const CODEX_EXEC_REPORTED_COMMAND_TURN = [
  "{\"type\":\"thread.started\",\"thread_id\":\"01a22a53-d267-7542-a21a-e21123ed0f0e\"}",
  "{\"type\":\"turn.started\"}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_0\",\"type\":\"agent_message\",\"text\":\"I’ll run `echo 42` and return its output as JSON.\"}}",
  "{\"type\":\"item.started\",\"item\":{\"id\":\"item_1\",\"type\":\"command_execution\",\"command\":\"/bin/zsh -lc 'echo 42'\",\"aggregated_output\":\"\",\"exit_code\":null,\"status\":\"in_progress\"}}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_1\",\"type\":\"command_execution\",\"command\":\"/bin/zsh -lc 'echo 42'\",\"aggregated_output\":\"42\\n\",\"exit_code\":0,\"status\":\"completed\"}}",
  "{\"type\":\"item.completed\",\"item\":{\"id\":\"item_2\",\"type\":\"agent_message\",\"text\":\"{\\\"answer\\\":42}\"}}",
  "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":43032,\"cached_input_tokens\":35200,\"cache_write_input_tokens\":0,\"output_tokens\":54,\"reasoning_output_tokens\":0}}",
]
