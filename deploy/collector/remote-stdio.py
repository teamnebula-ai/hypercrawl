#!/usr/bin/env python3
"""Run HyperCrawl over SSH, optionally connecting a local browser-page broker."""
import os
import shlex
import json
import pathlib
import re
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time

REMOTE_BOOTSTRAP = r'''
import fcntl
import os
import pathlib
import socket
import subprocess
import json
import re

def read_collector_handshake():
    # Read exactly the prelude, without buffering the MCP initialize frame.
    raw = bytearray()
    while len(raw) <= 1024:
        char = os.read(0, 1)
        if char == b"\n":
            break
        if not char:
            raise SystemExit("Missing Collector handshake")
        raw.extend(char)
    else:
        raise SystemExit("Invalid Collector handshake")
    try:
        data = json.loads(raw)
        if set(data) != {"token", "tenant", "port"} or data["tenant"] != "local":
            raise ValueError()
        if not isinstance(data["token"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", data["token"]):
            raise ValueError()
        if type(data["port"]) is not int or not 1024 <= data["port"] <= 65535:
            raise ValueError()
        return data
    except (ValueError, TypeError):
        raise SystemExit("Invalid Collector handshake")

def verify_collector_listener(port):
    # GatewayPorts=yes can broaden -R despite an explicit bind address. Prove
    # the allocated listener is loopback-only before making it available.
    listeners = []
    for name in ("tcp", "tcp6"):
        for line in pathlib.Path("/proc/net/" + name).read_text().splitlines()[1:]:
            fields = line.split()
            address, encoded_port = fields[1].split(":")
            if fields[3] == "0A" and int(encoded_port, 16) == port:
                listeners.append((name, address))
    if listeners != [("tcp", "0100007F")]:
        raise SystemExit("Collector reverse listener is not loopback-only")

def reserve_client_slot(root, limit=2):
    directory = pathlib.Path(root)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for slot in range(limit):
        fd = os.open(directory / str(slot), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            continue
        # Keep the lease until Node exits, including across execve below.
        os.set_inheritable(fd, True)
        return fd
    raise SystemExit("HyperCrawl stdio capacity is full (2 clients); use the hosted MCP endpoint or reconnect after an idle client exits")

pid = subprocess.check_output(
    ["systemctl", "show", "hypercrawl.service", "-p", "MainPID", "--value"], text=True
).strip()
if not pid.isdecimal() or int(pid) <= 0:
    raise SystemExit("HyperCrawl service is not running")
env = dict(item.split("=", 1) for item in
    pathlib.Path("/proc/" + pid + "/environ").read_bytes().decode().split("\0") if "=" in item)
if env.get("HYPERCRAWL_TENANT_ID", "local") != "local":
    raise SystemExit("Unexpected remote tenant; refusing to change account context")
if not any(env.get(key) for key in ("HYPERCRAWL_PROXIES", "HYPERCRAWL_PROXY", "HYPERCRAWL_PROXY_TEMPLATE")):
    raise SystemExit("Remote proxy configuration is missing; refusing direct egress")
# Stdio engines run outside hypercrawl.service's memory cgroup. Bound the
# aggregate client count BEFORE importing Node; dozens of idle clients alone
# can exhaust the 3.9 GiB VM. flock releases the lease on exit or a crash.
client_lease = reserve_client_slot("/home/hypercrawl/.cache/hypercrawl-stdio-clients")
env["HYPERCRAWL_MAX_SESSIONS"] = "1"
# The private channel belongs to this SSH client and the existing local tenant.
# Never inherit a different client's Collector credential from the service.
for key in ("HYPERCRAWL_COLLECTOR_URL", "HYPERCRAWL_COLLECTOR_TOKEN", "HYPERCRAWL_COLLECTOR_TENANT"):
    env.pop(key, None)
if len(__import__("sys").argv) > 1 and __import__("sys").argv[1] == "--collector":
    collector = read_collector_handshake()
    verify_collector_listener(collector["port"])
    env["HYPERCRAWL_COLLECTOR_URL"] = "http://127.0.0.1:" + str(collector["port"])
    env["HYPERCRAWL_COLLECTOR_TOKEN"] = collector["token"]
    env["HYPERCRAWL_COLLECTOR_TENANT"] = collector["tenant"]
# Each stdio client needs its own Collector bridge port. Port zero is rejected
# by CLI config, so reserve an available port until immediately before exec.
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
env["HYPERCRAWL_WS_PORT"] = str(sock.getsockname()[1])
env["HOME"] = "/home/hypercrawl"
os.chdir("/home/hypercrawl/hypercrawl")
# Close on stdin EOF so the bridge does not strand this client on the VM.
bootstrap = "data:text/javascript," + (
    "let idle;let closing=false;"
    "const stop=()=>{if(closing)return;closing=true;clearTimeout(idle);"
    "process.emit('beforeExit',0);setTimeout(()=>process.exit(0),5000)};"
    "const arm=()=>{clearTimeout(idle);idle=setTimeout(stop,300000);idle.unref()};"
    "process.stdin.once('resume',()=>process.stdin.on('data',arm));"
    "process.stdin.on('end',stop);arm()"
)
sock.close()
os.execve("/usr/bin/node", ["node", "--import", "tsx", "--import", bootstrap, "packages/cli/src/index.ts", "serve"], env)
'''


SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30",
               "-o", "ServerAliveCountMax=3", "-o", "StrictHostKeyChecking=yes"]
HOST = os.environ.get("HYPERCRAWL_REMOTE_SSH_HOST", "hypercrawl-remote")


def load_collector_config(path=None):
    """A missing default config keeps the existing hosted-only transport."""
    explicit = path is not None or "HYPERCRAWL_COLLECTOR_CONFIG" in os.environ
    path = path or os.environ.get("HYPERCRAWL_COLLECTOR_CONFIG") or pathlib.Path.home() / ".config/hypercrawl/collector.json"
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        if explicit:
            raise ValueError("Collector config was not found")
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid() or info.st_size > 4096:
            raise ValueError("Collector config must be owned and mode 0600")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            config = json.loads(handle.read(4097))
        if not isinstance(config, dict) or set(config) - {"extensionId", "token", "tenant", "port"}:
            raise ValueError()
        if config.get("tenant") != "local" or not re.fullmatch(r"[a-p]{32}", config.get("extensionId", "")):
            raise ValueError()
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", config.get("token", "")):
            raise ValueError()
        port = config.get("port", 9867)
        if type(port) is not int or not 1024 <= port <= 65535:
            raise ValueError()
        return {**config, "port": port}
    except (ValueError, TypeError):
        raise ValueError("Invalid Collector config (credentials omitted)") from None
    finally:
        os.close(fd)


def open_forward(control, local_port):
    result = subprocess.run(["/usr/bin/ssh", "-S", control, "-O", "forward", "-o", "ExitOnForwardFailure=yes",
                             "-R", f"127.0.0.1:0:127.0.0.1:{local_port}", HOST],
                            capture_output=True, text=True, timeout=15, check=True)
    value = result.stdout.strip()
    if not value.isdecimal() or not 1024 <= int(value) <= 65535:
        raise RuntimeError("SSH did not allocate a loopback Collector port")
    return int(value)


def run_with_collector(config):
    # A short private ControlPath also works within macOS's Unix socket limit.
    with tempfile.TemporaryDirectory(prefix="hc-", dir="/tmp") as directory:
        control = str(pathlib.Path(directory) / "ssh")
        master = subprocess.Popen(["/usr/bin/ssh", *SSH_OPTIONS, "-M", "-N", "-S", control,
                                   "-o", "ControlPersist=no", HOST], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        child = None
        previous = {}
        try:
            deadline = time.monotonic() + 16
            while not pathlib.Path(control).exists():
                if master.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("Collector SSH tunnel could not start")
                time.sleep(0.05)
            remote_port = open_forward(control, config["port"])
            command = "sudo -n -u hypercrawl /usr/bin/python3 -c " + shlex.quote(REMOTE_BOOTSTRAP) + " --collector"
            child = subprocess.Popen(["/usr/bin/ssh", *SSH_OPTIONS, "-S", control, "-T", HOST, command], stdin=subprocess.PIPE)
            # Only stdin carries the token; argv, shell commands, and logs do not.
            handshake = json.dumps({"token": config["token"], "tenant": config["tenant"], "port": remote_port}, separators=(",", ":")).encode() + b"\n"
            child.stdin.write(handshake)
            child.stdin.flush()

            def copy_input():
                try:
                    while True:
                        chunk = os.read(sys.stdin.fileno(), 65536)
                        if not chunk:
                            break
                        child.stdin.write(chunk)
                        child.stdin.flush()
                except (BrokenPipeError, OSError):
                    pass
                finally:
                    try:
                        child.stdin.close()
                    except (BrokenPipeError, OSError):
                        pass

            def forward_signal(signum, _frame):
                if child.poll() is None:
                    child.send_signal(signum)

            for signum in (signal.SIGINT, signal.SIGTERM):
                previous[signum] = signal.signal(signum, forward_signal)
            threading.Thread(target=copy_input, daemon=True).start()
            return child.wait()
        finally:
            for signum, handler in previous.items():
                signal.signal(signum, handler)
            if child is not None and child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            try:
                subprocess.run(["/usr/bin/ssh", "-S", control, "-O", "exit", HOST],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass
            if master.poll() is None:
                master.terminate()
            try:
                master.wait(timeout=5)
            except subprocess.TimeoutExpired:
                master.kill()
                master.wait()


def main():
    try:
        config = load_collector_config()
        if config is not None:
            return run_with_collector(config)
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
        print("HyperCrawl Collector connection failed; check the local broker and SSH connection (credentials omitted)", file=sys.stderr)
        return 1
    command = "sudo -n -u hypercrawl /usr/bin/python3 -c " + shlex.quote(REMOTE_BOOTSTRAP)
    os.execv("/usr/bin/ssh", ["ssh", "-T", *SSH_OPTIONS, HOST, command])


if __name__ == "__main__":
    sys.exit(main())
