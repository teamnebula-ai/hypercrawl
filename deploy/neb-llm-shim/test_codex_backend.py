"""Native Codex transport and fail-closed HTTP routing."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
spec = importlib.util.spec_from_file_location('codex_test_shim', HERE / 'neb_llm_shim.py')
shim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shim)


class CodexTests(unittest.TestCase):
    def test_native_transport_isolates_credentials_tools_and_large_prompt(self):
        from codex_backend import generate
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            record = root / 'record.json'
            binary = root / 'codex'
            binary.write_text('#!/usr/bin/env python3\nimport sys,os,json,pathlib\n'
                f'pathlib.Path({str(record)!r}).write_text(json.dumps({{"args":sys.argv[1:],"env":dict(os.environ),"input":sys.stdin.read()}}))\n'
                'pathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text("native answer")\n')
            binary.chmod(0o755)
            with patch.dict(os.environ, {'NEB_LLM_CODEX_BIN': str(binary), 'NEB_LLM_CODEX_HOME': td,
                                        'NEB_LLM_CODEX_MODEL': 'test-model', 'HERMES_LLM_TOKEN': 'must-not-leak',
                                        'OPENAI_API_KEY': 'must-not-leak', 'NODE_OPTIONS': 'must-not-load'}):
                answer = generate('System instructions', 'p' * 150000, None, 10)
            call = json.loads(record.read_text())
            self.assertEqual(answer, 'native answer')
            self.assertEqual(len(call['input']), 150000)
            self.assertNotIn('p' * 150000, call['args'])
            self.assertNotIn('HERMES_LLM_TOKEN', call['env'])
            self.assertNotIn('OPENAI_API_KEY', call['env'])
            self.assertNotIn('NODE_OPTIONS', call['env'])
            self.assertIn('model_provider="openai"', call['args'])
            self.assertIn('mcp_servers={}', call['args'])
            self.assertIn('--ignore-user-config', call['args'])
            self.assertIn('--ignore-rules', call['args'])
            self.assertIn('features.shell_tool=false', call['args'])
            self.assertIn('features.plugins=false', call['args'])
            self.assertIn('developer_instructions="System instructions"', call['args'])

    def test_image_is_attached_and_failure_never_returns_partial_output(self):
        from codex_backend import generate
        with tempfile.TemporaryDirectory() as td:
            record = Path(td) / 'image-arg.txt'
            image = Path(td) / 'image.png'
            image.write_bytes(b'png')
            binary = Path(td) / 'codex-fail'
            binary.write_text('#!/usr/bin/env python3\nimport sys,pathlib\n'
                f'pathlib.Path({str(record)!r}).write_text(sys.argv[sys.argv.index("--image")+1])\n'
                'pathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text("partial")\n'
                'sys.stderr.write("private prompt must not escape")\nsys.exit(1)\n')
            binary.chmod(0o755)
            with patch.dict(os.environ, {'NEB_LLM_CODEX_BIN': str(binary), 'NEB_LLM_CODEX_HOME': td}):
                with self.assertRaisesRegex(RuntimeError, '^Codex generation failed$'):
                    generate('system', 'prompt', str(image), 10)
            self.assertEqual(record.read_text(), str(image))

    def test_timeout_terminates_native_process(self):
        from codex_backend import generate
        with tempfile.TemporaryDirectory() as td:
            record = Path(td) / 'pid'
            binary = Path(td) / 'codex-hang'
            binary.write_text('#!/usr/bin/env python3\nimport os,time,pathlib\n'
                f'pathlib.Path({str(record)!r}).write_text(str(os.getpid()))\n'
                'time.sleep(30)\n')
            binary.chmod(0o755)
            with patch.dict(os.environ, {'NEB_LLM_CODEX_BIN': str(binary), 'NEB_LLM_CODEX_HOME': td}):
                with self.assertRaisesRegex(RuntimeError, '^Codex generation timed out$'):
                    generate('system', 'prompt', None, 1)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(record.read_text()), 0)

    def _request(self, fail=False):
        with patch.object(shim, 'BACKEND', 'codex', create=True), patch.object(shim, 'TOKEN', 'test-bearer'), \
             patch.object(shim, 'call_codex', create=True, side_effect=RuntimeError('failure') if fail else None, return_value='answer') as codex, \
             patch.object(shim, 'call_claude') as claude, patch.object(shim, 'call_next') as nxt:
            server = ThreadingHTTPServer(('127.0.0.1', 0), shim.Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                health = json.load(urllib.request.urlopen(url + '/health'))
                self.assertEqual(health['primary'], 'codex')
                self.assertEqual(health['fallback'], 'absent')
                self.assertEqual(health['next'], 'none')
                req = urllib.request.Request(url + '/llm/generate', json.dumps({'system': 's', 'prompt': 'p'}).encode(), headers={'Authorization': 'Bearer test-bearer'})
                try:
                    response = urllib.request.urlopen(req)
                except urllib.error.HTTPError as e:
                    response = e
                self.assertEqual(response.status, 502 if fail else 200)
                body = json.load(response)
                response.close()
                if not fail:
                    self.assertEqual(body['via'], 'codex')
                    self.assertEqual(body['text'], 'answer')
                codex.assert_called_once()
                claude.assert_not_called()
                nxt.assert_not_called()
            finally:
                server.shutdown()
                server.server_close()

    def test_http_success_native_codex(self):
        self._request()

    def test_http_failure_cannot_fall_back(self):
        self._request(fail=True)


if __name__ == '__main__':
    unittest.main()
