#!/usr/bin/env python3
"""Keep xvfb-run alive while the actual serving process drains on a stop signal."""
import os
import select
import signal
import subprocess
import sys


def run(command):
    if not command:
        raise ValueError("expected the serving command")
    pending = []

    def request_stop(signum, _frame):
        if not pending:
            pending.append(signum)

    previous = {sig: signal.signal(sig, request_stop)
                for sig in (signal.SIGINT, signal.SIGTERM)}
    read_fd, write_fd = os.pipe()
    child_fd = None
    process = None
    try:
        # exec preserves the reported PID; arguments stay data, never shell code.
        launch = ('import os, sys; fd = int(sys.argv[1]); '
                  'os.write(fd, (str(os.getpid()) + "\\n").encode()); '
                  'os.close(fd); os.execvp(sys.argv[2], sys.argv[2:])')
        process = subprocess.Popen(
            ["xvfb-run", "-a", sys.executable, "-c", launch,
             str(write_fd), *command],
            pass_fds=(write_fd,), start_new_session=True)
        os.close(write_fd)
        write_fd = None
        data = b""
        pid = None
        forwarded = False
        while True:
            if read_fd is not None and select.select([read_fd], [], [], 0.05)[0]:
                chunk = os.read(read_fd, 64)
                data += chunk
                if b"\n" in data:
                    pid = int(data.split(b"\n", 1)[0])
                    # Pin the Linux process identity before delivering a signal.
                    if hasattr(os, "pidfd_open"):
                        try:
                            child_fd = os.pidfd_open(pid)
                        except ProcessLookupError:
                            pid = None
                    os.close(read_fd)
                    read_fd = None
                elif not chunk:
                    os.close(read_fd)
                    read_fd = None
            if pending and pid is not None and not forwarded:
                try:
                    if child_fd is not None:
                        signal.pidfd_send_signal(child_fd, pending[0])
                    else:
                        os.kill(pid, pending[0])
                except ProcessLookupError:
                    pass
                forwarded = True
            status = process.poll()
            if status is not None:
                return status if status >= 0 else 128 - status
            if read_fd is None:
                # wait(timeout) avoids a hot loop and retries after signal delivery.
                try:
                    process.wait(timeout=0.05)
                except subprocess.TimeoutExpired:
                    pass
    finally:
        for fd in (read_fd, write_fd, child_fd):
            if fd is not None:
                os.close(fd)
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    try:
        sys.exit(run(sys.argv[1:]))
    except (OSError, ValueError):
        print("HyperCrawl display launcher failed to start", file=sys.stderr)
        sys.exit(1)
