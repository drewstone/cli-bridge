#!/usr/bin/env python3
"""Prove a hand-built Claude Code JSONL resumes and the next turn sends it.

The record shape is the main-chain shape measured from Claude's own store:
``~/.claude/projects/<cwd with every non-alphanumeric turned into a dash>/<sessionId>.jsonl``.
A root user record has ``parentUuid`` null and string ``message.content``.
The assistant's ``parentUuid`` is that user's uuid, and its content is text
parts. A ``last-prompt`` record names the assistant as ``leafUuid``. No
sidechain (``agent-*.jsonl``) fields are copied.

This talks only to a loopback Anthropic stand-in. It does not read a seat,
a key, or a real transcript. Exit 0 only when the resumed turn's request
contains the planted user text, the planted assistant text, and the new
question.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SECRET = "Selected user part 74f2."
ACK = "Selected assistant acknowledgement c184."
QUESTION = "First destination user turn e083."
MARKER = "MARKER"
# The one version this run proves. A run against any other binary stops before it writes anything.
WANT_VERSION = os.environ.get("CLAUDE_WANT_VERSION", "2.1.334")


def project_dir(config_dir: Path, cwd: Path) -> Path:
    encoded = "".join(ch if ch.isalnum() else "-" for ch in str(cwd))
    return config_dir / "projects" / encoded


def version_token(binary: str) -> str:
    out = subprocess.run(
        [binary, "--version"],
        check=True,
        capture_output=True,
        text=True,
    )
    text = f"{out.stdout}\n{out.stderr}"
    for line in text.splitlines():
        token = line.split()[0] if line.split() else ""
        if token == WANT_VERSION:
            return token
    raise SystemExit(f"WANT_VERSION {WANT_VERSION} GOT " + text.strip().splitlines()[-1][:80])


def write_transcript(path: Path, cwd: Path, version: str) -> str:
    session = str(uuid.uuid4())
    user_id = str(uuid.uuid4())
    assistant_id = str(uuid.uuid4())
    prompt_id = str(uuid.uuid4())
    common = {
        "sessionId": session,
        "cwd": str(cwd),
        "version": version,
        "isSidechain": False,
        "userType": "external",
        "entrypoint": "sdk-cli",
        "gitBranch": "HEAD",
    }
    user = {
        **common,
        "type": "user",
        "uuid": user_id,
        "parentUuid": None,
        "timestamp": "2026-08-01T20:00:00.000Z",
        "permissionMode": "bypassPermissions",
        "promptId": prompt_id,
        "promptSource": "sdk",
        "turnOrigin": "sdk",
        "message": {"role": "user", "content": SECRET},
    }
    assistant = {
        **common,
        "type": "assistant",
        "uuid": assistant_id,
        "parentUuid": user_id,
        "timestamp": "2026-08-01T20:00:01.000Z",
        "requestId": "req_proofhist0001",
        "message": {
            "role": "assistant",
            "model": "claude-sonnet-4-5",
            "id": "msg_proofhist0001",
            "type": "message",
            "content": [{"type": "text", "text": ACK}],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "stop_details": None,
            "diagnostics": None,
            "usage": {
                "input_tokens": 12,
                "output_tokens": 8,
                "cache_creation_input_tokens": 0,
                "cache_read_input_tokens": 0,
            },
        },
    }
    leaf = {
        "type": "last-prompt",
        "lastPrompt": SECRET,
        "leafUuid": assistant_id,
        "sessionId": session,
    }
    path.write_text(
        "\n".join(json.dumps(row) for row in (user, assistant, leaf)) + "\n",
        encoding="utf-8",
    )
    path.chmod(0o600)
    return session


def sse(text: str) -> bytes:
    def event(name: str, payload: dict) -> bytes:
        return f"event: {name}\ndata: {json.dumps(payload)}\n\n".encode()

    parts = [
        event(
            "message_start",
            {
                "type": "message_start",
                "message": {
                    "id": "msg_fixture",
                    "type": "message",
                    "role": "assistant",
                    "content": [],
                    "model": "claude-sonnet-4-5",
                    "stop_reason": None,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 12, "output_tokens": 1},
                },
            },
        ),
        event(
            "content_block_start",
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
        ),
        event(
            "content_block_delta",
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": text},
            },
        ),
        event("content_block_stop", {"type": "content_block_stop", "index": 0}),
        event(
            "message_delta",
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                "usage": {"output_tokens": 4},
            },
        ),
        event("message_stop", {"type": "message_stop"}),
    ]
    return b"".join(parts)


def serve(bodies: list[bytes], paths: list[str]) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self) -> None:  # noqa: N802
            paths.append(f"GET {self.path}")
            raw = b'{"ok":true}'
            self._send(200, "application/json", raw)

        def do_POST(self) -> None:  # noqa: N802
            paths.append(f"POST {self.path}")
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length else b""
            bodies.append(raw)
            if self.path.split("?", 1)[0].rstrip("/").endswith("count_tokens"):
                self._send(200, "application/json", b'{"input_tokens":12}')
                return
            stream = False
            try:
                parsed = json.loads(raw.decode("utf-8")) if raw else {}
                stream = bool(parsed.get("stream"))
            except json.JSONDecodeError:
                parsed = {}
            if stream:
                payload = sse("native fixture completion")
                self._send(200, "text/event-stream", payload)
                return
            reply = {
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": parsed.get("model") or "claude-sonnet-4-5",
                "content": [{"type": "text", "text": "native fixture completion"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 12, "output_tokens": 4},
            }
            self._send(200, "application/json", json.dumps(reply).encode())

        def _send(self, status: int, content_type: str, payload: bytes) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, fmt: str, *args) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def redact(text: str) -> str:
    for planted in (SECRET, ACK, QUESTION):
        text = text.replace(planted, MARKER)
    kept = []
    for line in text.splitlines():
        lower = line.lower()
        if any(word in lower for word in ("authorization", "api_key", "apikey", "sk-ant", "bearer", "token", "oauth")):
            continue
        kept.append(line)
    return "\n".join(kept)[-1500:]


def main() -> int:
    binary = os.environ.get("CLAUDE_BIN", "")
    if not binary or not os.access(binary, os.X_OK):
        print("MISSING_CLAUDE")
        return 2
    version = version_token(binary)

    work = Path(os.environ.get("PROOF_WORK", "/tmp/bridgehistoryproof")).resolve()
    home = work / "home"
    cwd = work / "workspace"
    config = home / ".claude"
    cwd.mkdir(parents=True, exist_ok=True)
    config.mkdir(parents=True, exist_ok=True)
    transcript = project_dir(config, cwd) / "pending.jsonl"
    transcript.parent.mkdir(parents=True, exist_ok=True)
    session = write_transcript(transcript, cwd, version)
    final = transcript.with_name(f"{session}.jsonl")
    transcript.rename(final)

    bodies: list[bytes] = []
    paths: list[str] = []
    server = serve(bodies, paths)
    port = server.server_address[1]
    debug = work / "debug.log"

    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(home),
        "CLAUDE_CONFIG_DIR": str(config),
        "TMPDIR": str(work),
        "LANG": "C.UTF-8",
        "ANTHROPIC_API_KEY": "public-loopback-fixture",
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}",
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "DISABLE_AUTOUPDATER": "1",
    }
    argv = [
        binary,
        "--bare",
        "--print",
        "--output-format",
        "json",
        "--permission-mode",
        "bypassPermissions",
        "--permission-prompts",
        "none",
        "--allow-dangerously-skip-permissions",
        "--dangerously-skip-permissions",
        "--debug-file",
        str(debug),
        "--resume",
        session,
        "--model",
        "sonnet",
        QUESTION,
    ]
    proc = subprocess.Popen(
        argv,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline and proc.poll() is None:
        blob_now = b"\n".join(bodies)
        if SECRET.encode() in blob_now and ACK.encode() in blob_now and QUESTION.encode() in blob_now:
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            break
        time.sleep(0.25)
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
    stdout, stderr = proc.communicate()
    server.shutdown()
    blob = b"\n".join(bodies).decode("utf-8", "replace")
    print(f"VERSION {version}")
    print("PATHS " + " | ".join(paths)[:500])
    print(f"HAS_SECRET {int(SECRET in blob)}")
    print(f"HAS_ACK {int(ACK in blob)}")
    print(f"HAS_QUESTION {int(QUESTION in blob)}")
    print(f"EXIT {proc.returncode}")
    print("STDERR " + redact(stderr or ""))
    if stdout:
        print("STDOUT " + redact(stdout)[-400:])
    if debug.exists():
        interesting = []
        for line in debug.read_text(errors="replace").splitlines():
            if any(word in line.lower() for word in ("error", "resume", "session", "not found", "jsonl")):
                interesting.append(line)
        print("DEBUG " + redact("\n".join(interesting[-40:])))
    if SECRET in blob and ACK in blob and QUESTION in blob:
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
