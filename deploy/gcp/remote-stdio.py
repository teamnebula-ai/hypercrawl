#!/usr/bin/env python3
"""Run the deployed HyperCrawl CLI over authenticated SSH, without local secrets."""
import os
import shlex

REMOTE_BOOTSTRAP = r'''
import os
import pathlib
import socket
import subprocess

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
# Each stdio client needs its own Collector bridge port. Port zero is rejected
# by CLI config, so reserve an available port until immediately before exec.
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
env["HYPERCRAWL_WS_PORT"] = str(sock.getsockname()[1])
env["HOME"] = "/home/hypercrawl"
os.chdir("/home/hypercrawl/hypercrawl")
# Close on stdin EOF so the bridge does not strand this client on the VM.
bootstrap = "data:text/javascript,process.stdin.on('end',()=>process.exit(0))"
sock.close()
os.execve("/usr/bin/node", ["node", "--import", "tsx", "--import", bootstrap, "packages/cli/src/index.ts", "serve"], env)
'''


def main():
    command = "sudo -n -u hypercrawl /usr/bin/python3 -c " + shlex.quote(REMOTE_BOOTSTRAP)
    os.execv("/usr/bin/ssh", ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
        "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3",
        "-o", "StrictHostKeyChecking=yes", "hypercrawl-gcp", command])


if __name__ == "__main__":
    main()
