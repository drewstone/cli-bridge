#!/usr/bin/env python3
"""Own one pseudo-terminal for an interactive session.

Node has no pseudo-terminal of its own, and a native addon would add a build step to every install.
This helper is the whole terminal owner: it forks the runner as the session leader of a new terminal
and relays bytes until the runner exits.

  fd 0  bytes for the terminal (the user's keys)
  fd 1  bytes from the terminal (the runner's output)
  fd 3  control lines, one JSON object each:
          {"resize": [cols, rows]}                 set the size; the kernel sends SIGWINCH
          {"signal": "TERM" | "KILL" | "HUP"}      signal the runner's process group
  fd 4  JSON lines: {"written": n} (total input bytes accepted by the PTY master),
        then {"exitCode": n} or {"exitSignal": "SIGTERM"}

usage: pty-host.py <cols> <rows> -- <command> [args...]

When fd 0 closes or fd 1 breaks, the owner is gone: the runner's group gets SIGHUP, as it would from a closed
terminal, and its output is dropped. A runner still there ORPHAN_GRACE_SECONDS later is killed, so a terminal never
outlives its owner by more than that.
"""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

CONTROL_FD = 3
STATUS_FD = 4
SIGNALS = {"TERM": signal.SIGTERM, "KILL": signal.SIGKILL, "HUP": signal.SIGHUP}
# The same grace the owner gives a runner it stops (STOP_GRACE_MS in sessions.ts).
ORPHAN_GRACE_SECONDS = 30.0
MAX_PENDING_INPUT = 1 << 20


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def signal_group(pid, signum):
    try:
        os.killpg(pid, signum)
    except ProcessLookupError:
        pass


def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            view = view[os.write(fd, view):]
        except InterruptedError:
            continue


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    if sys.argv[3] != "--" or len(sys.argv) < 5:
        sys.stderr.write("usage: pty-host.py <cols> <rows> -- <command> [args...]\n")
        return 2
    command = sys.argv[4:]

    master, slave = pty.openpty()
    # Size the terminal before the runner exists, so its first read of the size is already right.
    set_size(slave, cols, rows)
    pid = os.fork()
    if pid == 0:
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        os.closerange(3, 4096)
        try:
            os.execvp(command[0], command)
        except OSError as error:
            os.write(2, f"cli-bridge: cannot start {command[0]}: {error.strerror}\r\n".encode())
        os._exit(127)
    os.close(slave)
    # A large paste can fill the PTY while the runner is waiting. Keep servicing control
    # and output until the rest of the paste fits, including a stop request during a write.
    os.set_blocking(master, False)

    pending_input = bytearray()
    written_total = 0
    receipts_open = True
    control_buffer = b""
    stdin_open = True
    control_open = True
    status = None
    drain_until = None
    output_open = True
    kill_at = None

    def owner_gone():
        nonlocal kill_at
        if kill_at is None and status is None:
            signal_group(pid, signal.SIGHUP)
            kill_at = time.monotonic() + ORPHAN_GRACE_SECONDS

    while True:
        readers = [master]
        if stdin_open and status is None and len(pending_input) < MAX_PENDING_INPUT:
            readers.append(0)
        if control_open:
            readers.append(CONTROL_FD)
        writers = [master] if pending_input and status is None else []
        try:
            readable, writable, _ = select.select(readers, writers, [], 0.2)
        except InterruptedError:
            continue

        if master in readable:
            try:
                chunk = os.read(master, 65536)
            except BlockingIOError:
                chunk = None
            except OSError as error:
                # Linux reports the last close of the terminal's other side as EIO.
                if error.errno != errno.EIO:
                    raise
                chunk = b""
            if chunk:
                if output_open:
                    try:
                        write_all(1, chunk)
                    except BrokenPipeError:
                        output_open = False
                        owner_gone()
                if drain_until is not None:
                    drain_until = time.monotonic() + 0.2
            elif chunk == b"":
                receipts_open = False
                if status is not None:
                    break

        if master in writable and pending_input and status is None:
            try:
                written = os.write(master, pending_input[:65536])
                del pending_input[:written]
                written_total += written
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EIO):
                    raise
                if error.errno == errno.EIO:
                    # Never confirm a later byte count across a hole in the stream.
                    receipts_open = False
                    pending_input.clear()
            else:
                if receipts_open:
                    try:
                        write_all(STATUS_FD, (json.dumps({"written": written_total}) + "\n").encode())
                    except BrokenPipeError:
                        receipts_open = False
                        owner_gone()

        if 0 in readable:
            data = os.read(0, min(65536, MAX_PENDING_INPUT - len(pending_input)))
            if data:
                pending_input += data
            else:
                stdin_open = False
                owner_gone()

        if CONTROL_FD in readable:
            data = os.read(CONTROL_FD, 65536)
            if not data:
                control_open = False
                # With input backpressured we may never read EOF from fd 0.
                owner_gone()
            control_buffer += data
            while b"\n" in control_buffer:
                line, control_buffer = control_buffer.split(b"\n", 1)
                if not line.strip():
                    continue
                message = json.loads(line)
                if "resize" in message:
                    set_size(master, int(message["resize"][0]), int(message["resize"][1]))
                elif message.get("signal") in SIGNALS:
                    signal_group(pid, SIGNALS[message["signal"]])

        if status is None:
            done, raw = os.waitpid(pid, os.WNOHANG)
            if done == pid:
                if os.WIFSIGNALED(raw):
                    status = {"exitSignal": signal.Signals(os.WTERMSIG(raw)).name}
                else:
                    status = {"exitCode": os.WEXITSTATUS(raw)}
                # A child of the runner can hold the terminal open; give its last output a moment.
                drain_until = time.monotonic() + 0.2
            elif kill_at is not None and time.monotonic() >= kill_at:
                signal_group(pid, signal.SIGKILL)
                kill_at = float("inf")
        elif drain_until is not None and time.monotonic() >= drain_until:
            break

    signal_group(pid, signal.SIGHUP)
    os.close(master)
    try:
        write_all(STATUS_FD, (json.dumps(status) + "\n").encode())
    except BrokenPipeError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
