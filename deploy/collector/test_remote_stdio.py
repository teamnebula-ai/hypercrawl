"""Transport regression tests: no browser, credentials, or SSH server required."""
import ast
import importlib.util
import io
import json
import os
import pathlib
import re
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location("remote_stdio", pathlib.Path(__file__).with_name("remote-stdio.py"))
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)

CONFIG = {"extensionId": "abcdefghijklmnopabcdefghijklmnop", "token": "test-token-" * 5, "tenant": "local", "port": 9867}


def remote_functions():
    # Exercise the same functions embedded in the SSH bootstrap without executing
    # service discovery, account database access, or the Node process.
    module = ast.parse(remote.REMOTE_BOOTSTRAP)
    functions = ast.Module(body=[node for node in module.body if isinstance(node, ast.FunctionDef)], type_ignores=[])
    namespace = {"os": os, "json": json, "re": re, "pathlib": pathlib}
    exec(compile(functions, "remote-bootstrap", "exec"), namespace)
    return namespace


class CollectorConfigTests(unittest.TestCase):
    def test_secure_config_and_fail_closed_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "collector.json"
            path.write_text(json.dumps(CONFIG))
            path.chmod(0o600)
            self.assertEqual(remote.load_collector_config(path), CONFIG)
            path.chmod(0o644)
            with self.assertRaisesRegex(ValueError, "credentials omitted"):
                remote.load_collector_config(path)
            path.chmod(0o600)
            linked = path.with_name("link")
            linked.symlink_to(path)
            with self.assertRaises(OSError):
                remote.load_collector_config(linked)

    def test_default_absence_preserves_hosted_transport(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {}, clear=True), patch.object(pathlib.Path, "home", return_value=pathlib.Path(directory)):
            self.assertIsNone(remote.load_collector_config())
            with self.assertRaises(ValueError):
                remote.load_collector_config(pathlib.Path(directory) / "missing")

    def test_tenant_types_and_errors_never_echo_token(self):
        for changes in [{"tenant": "other"}, {"port": True}, {"token": []}, {"extensionId": "bad"}, {"extra": True}]:
            with self.subTest(changes=changes), tempfile.TemporaryDirectory() as directory:
                path = pathlib.Path(directory) / "collector.json"
                path.write_text(json.dumps({**CONFIG, **changes}))
                path.chmod(0o600)
                with self.assertRaises(ValueError) as caught:
                    remote.load_collector_config(path)
                self.assertNotIn(CONFIG["token"], str(caught.exception))


class CollectorTransportTests(unittest.TestCase):
    def test_dynamic_forward_is_explicitly_loopback(self):
        with patch.object(remote.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "32001\n", "")) as run:
            self.assertEqual(remote.open_forward("/tmp/control", 9867), 32001)
            self.assertIn("127.0.0.1:0:127.0.0.1:9867", run.call_args.args[0])
            self.assertIn("ExitOnForwardFailure=yes", run.call_args.args[0])
        with patch.object(remote.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "unexpected", "")):
            with self.assertRaises(RuntimeError):
                remote.open_forward("/tmp/control", 9867)

    def test_token_uses_stdin_and_tunnel_is_cleaned_up(self):
        master = MagicMock()
        master.poll.return_value = None
        child = MagicMock()
        child.poll.return_value = 0
        child.wait.return_value = 0
        child.stdin = io.BytesIO()
        with patch.object(remote.subprocess, "Popen", side_effect=[master, child]) as popen, \
             patch.object(remote.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "32001\n", "")) as run, \
             patch.object(pathlib.Path, "exists", return_value=True), patch.object(remote.threading, "Thread"):
            self.assertEqual(remote.run_with_collector(CONFIG), 0)
        handshake = json.loads(child.stdin.getvalue())
        self.assertEqual(handshake, {"port": 32001, "token": CONFIG["token"], "tenant": "local"})
        self.assertNotIn(CONFIG["token"], repr(popen.call_args_list))
        self.assertNotIn(CONFIG["token"], repr(run.call_args_list))
        self.assertIn("exit", run.call_args_list[-1].args[0])
        master.terminate.assert_called_once()

    def test_handshake_does_not_consume_mcp_bytes(self):
        functions = remote_functions()
        read_fd, write_fd = os.pipe()
        original_read = os.read
        try:
            handshake = {"token": CONFIG["token"], "tenant": "local", "port": 32001}
            mcp = b'{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'
            os.write(write_fd, json.dumps(handshake).encode() + b"\n" + mcp)
            os.close(write_fd)
            with patch.object(os, "read", side_effect=lambda _fd, count: original_read(read_fd, count)):
                self.assertEqual(functions["read_collector_handshake"](), handshake)
            self.assertEqual(original_read(read_fd, 4096), mcp)
        finally:
            os.close(read_fd)

    def test_remote_listener_check_rejects_gatewayports_wildcard(self):
        functions = remote_functions()
        def table(address):
            return "sl local_address rem_address st\n0: " + address + ":7D01 00000000:0000 0A\n"
        def read_table(path):
            return table("0100007F") if str(path).endswith("/tcp") else "sl local_address rem_address st\n"
        with patch.object(pathlib.Path, "read_text", autospec=True, side_effect=read_table):
            functions["verify_collector_listener"](32001)
        with patch.object(pathlib.Path, "read_text", return_value=table("00000000")):
            with self.assertRaisesRegex(SystemExit, "not loopback-only"):
                functions["verify_collector_listener"](32001)


if __name__ == "__main__":
    unittest.main()
