import ast
import fcntl
import importlib.util
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("remote_stdio", ROOT / "deploy/collector/remote-stdio.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
tree = ast.parse(module.REMOTE_BOOTSTRAP)
definition = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "reserve_client_slot")
namespace = {"fcntl": fcntl, "os": os, "pathlib": pathlib}
exec(compile(ast.Module(body=[definition], type_ignores=[]), "admission", "exec"), namespace)
reserve = namespace["reserve_client_slot"]


class StdioAdmissionTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node is not installed")
    def test_bootstrap_does_not_drain_input_before_mcp_transport_starts(self):
        assignment = next(n for n in tree.body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "bootstrap" for t in n.targets))
        values = {}
        exec(compile(ast.Module(body=[assignment], type_ignores=[]), "bootstrap", "exec"), values)
        script = "await new Promise(r=>setTimeout(r,150));process.stdin.on('data',d=>{process.stdout.write(d);process.exit(0)})"
        result = subprocess.run([shutil.which("node"), "--import", values["bootstrap"], "--input-type=module", "-e", script], input="initialize fixture", capture_output=True, text=True, timeout=3)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "initialize fixture")

    def test_limits_clients_and_reclaims_closed_lease(self):
        with tempfile.TemporaryDirectory() as root:
            first = reserve(root)
            second = reserve(root)
            try:
                with self.assertRaisesRegex(SystemExit, "capacity is full"):
                    reserve(root)
                self.assertTrue(os.get_inheritable(first))
                self.assertEqual(os.stat(pathlib.Path(root) / "0").st_mode & 0o777, 0o600)
                os.close(first)
                first = reserve(root)
            finally:
                os.close(first)
                os.close(second)

    def test_lease_survives_exec_and_releases_on_child_exit(self):
        with tempfile.TemporaryDirectory() as root:
            # Exercise actual exec with the reserved descriptor rather than
            # relying on Python's subprocess descriptor defaults.
            source = "import os,sys,fcntl,pathlib\n" + ast.unparse(definition) + "\nfd=reserve_client_slot(sys.argv[1],1)\nos.execv(sys.executable,[sys.executable,'-c',\"import os,sys;os.fstat(int(sys.argv[1]));print('ready',flush=True);sys.stdin.read()\",str(fd)])"
            child = subprocess.Popen([sys.executable, "-c", source, root], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                with self.assertRaises(SystemExit):
                    reserve(root, 1)
                child.communicate(timeout=5)
                self.assertEqual(child.returncode, 0)
                fd = reserve(root, 1)
                os.close(fd)
            finally:
                if child.poll() is None:
                    child.kill()
                child.communicate()

    @unittest.skipUnless(shutil.which("node"), "Node is not installed")
    def test_node_keeps_the_lease_across_exec(self):
        with tempfile.TemporaryDirectory() as root:
            script = "require('fs').fstatSync(Number(process.argv[1]));process.stdout.write('ready\\n');process.stdin.resume()"
            source = "import os,sys,fcntl,pathlib\n" + ast.unparse(definition) + "\nfd=reserve_client_slot(sys.argv[1],1)\nos.execv(sys.argv[2],[sys.argv[2],'-e',sys.argv[3],str(fd)])"
            child = subprocess.Popen([sys.executable, "-c", source, root, shutil.which("node"), script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                with self.assertRaises(SystemExit):
                    reserve(root, 1)
                child.communicate(timeout=5)
                self.assertEqual(child.returncode, 0)
                fd = reserve(root, 1)
                os.close(fd)
            finally:
                if child.poll() is None:
                    child.kill()
                child.communicate()


if __name__ == "__main__":
    unittest.main()
