"""Exercise the supervisor without installing or stopping a system service."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

LAUNCHER = Path(__file__).resolve().parents[1] / "serve-xvfb.py"
CHILD = '''import os, signal, time
from pathlib import Path
root = Path(os.environ["FIXTURE_ROOT"])
def stop(sig, frame):
    root.joinpath("signal").write_text(str(sig))
    time.sleep(0.2)
    root.joinpath("display-during-drain").write_text(str(root.joinpath("display").exists()))
    raise SystemExit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
root.joinpath("ready").write_text(str(os.getpid()))
while True: time.sleep(0.05)
'''
WRAPPER = '''#!/usr/bin/env python3
import os, subprocess, sys, time
from pathlib import Path
root = Path(os.environ["FIXTURE_ROOT"])
root.joinpath("wrapper-ready").touch()
delay = root / "delay"
time.sleep(float(delay.read_text()) if delay.exists() else 0)
root.joinpath("display").touch()
child = subprocess.Popen(sys.argv[2:], close_fds=False)
try: status = child.wait()
finally: root.joinpath("display").unlink()
sys.exit(status if status >= 0 else 128 - status)
'''


class DisplaySupervisorTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        wrapper = self.root / "xvfb-run"
        wrapper.write_text(WRAPPER)
        wrapper.chmod(0o700)
        self.env = {**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
                    "FIXTURE_ROOT": str(self.root)}

    def start(self, command, **env):
        process = subprocess.Popen([sys.executable, str(LAUNCHER), *command],
                                   env={**self.env, **env}, start_new_session=True)
        def cleanup():
            if process.poll() is None:
                process.terminate()
                try: process.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=4)
        self.addCleanup(cleanup)
        return process

    def wait_file(self, name):
        deadline = time.monotonic() + 4
        while not self.root.joinpath(name).exists():
            if time.monotonic() >= deadline:
                self.fail("fixture did not create " + name)
            time.sleep(0.01)

    def test_signals_keep_display_alive_until_drain(self):
        for sig in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(signal=sig):
                for name in ("ready", "signal", "display-during-drain"):
                    self.root.joinpath(name).unlink(missing_ok=True)
                process = self.start([sys.executable, "-c", CHILD])
                self.wait_file("ready")
                process.send_signal(sig)
                self.assertEqual(process.wait(timeout=4), 0)
                self.assertEqual(self.root.joinpath("signal").read_text(), str(sig))
                self.assertEqual(self.root.joinpath("display-during-drain").read_text(), "True")
                self.assertFalse(self.root.joinpath("display").exists())

    def test_stop_before_child_launch_is_forwarded(self):
        self.root.joinpath("delay").write_text("0.2")
        process = self.start(["/bin/bash", "-c", "trap 'exit 0' TERM; touch \"$FIXTURE_ROOT/ready\"; while :; do sleep .05; done"])
        self.wait_file("wrapper-ready")
        process.terminate()
        # The queued signal may arrive before exec, in which case shell exits 143.
        self.assertIn(process.wait(timeout=4), (0, 143))
        self.assertFalse(self.root.joinpath("display").exists())

    def test_exit_status_and_literal_arguments(self):
        process = self.start([sys.executable, "-c", "import sys; sys.exit(23 if sys.argv[1] == '$(touch nope); hi' else 1)",
                              "$(touch nope); hi"])
        self.assertEqual(process.wait(timeout=4), 23)
        self.assertFalse(self.root.joinpath("display").exists())

    def test_missing_command_fails(self):
        self.assertNotEqual(self.start([]).wait(timeout=4), 0)

    def test_xvfb_start_failure_propagates(self):
        self.root.joinpath("xvfb-run").write_text("#!/bin/sh\nexit 42\n")
        self.assertEqual(self.start([sys.executable, "-c", CHILD]).wait(timeout=4), 42)

    def test_units_use_matching_signal_contract(self):
        deploy = LAUNCHER.parent
        startup = deploy.joinpath("gcp/vm-startup.sh").read_text()
        self.assertIn("serve-xvfb.py /usr/bin/node packages/cli/dist/serve.mjs", startup)
        self.assertIn("npm run typecheck && npm run build:serve", startup)
        self.assertNotIn("--import tsx packages/cli/src/index.ts", startup)
        self.assertIn("setup_22.x", startup)
        self.assertIn("KillMode=mixed", deploy.joinpath("gcp/hypercrawl-memory-safety.conf").read_text())
        self.assertIn("KillMode=mixed", deploy.joinpath("hypercrawl.service").read_text())
        unit = deploy.joinpath("hypercrawl.service").read_text()
        self.assertIn("packages/cli/dist/serve.mjs", unit)
        self.assertNotIn("npx tsx", unit)
        self.assertNotIn("--import tsx", unit)


if __name__ == "__main__":
    unittest.main()
