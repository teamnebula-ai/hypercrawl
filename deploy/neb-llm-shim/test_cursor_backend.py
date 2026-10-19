"""Cursor ask-mode transport and fail-closed HTTP routing."""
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
spec = importlib.util.spec_from_file_location('cursor_test_shim', HERE / 'neb_llm_shim.py')
shim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shim)


def cursor_env(binary: Path, **extra):
    auth = binary.parent / 'cli-login.json'
    auth.write_text('login-marker')
    env = {
        'NEB_LLM_CURSOR_BIN': str(binary),
        'NEB_LLM_CURSOR_AUTH_FILE': str(auth),
        'CURSOR_API_KEY': 'test-cursor-key',
    }
    env.update(extra)
    return env, auth


class CursorTests(unittest.TestCase):
    def test_ask_transport_uses_the_cli_login_and_keeps_the_prompt_off_argv(self):
        from cursor_backend import generate
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            record = root / 'record.json'
            binary = root / 'agent'
            binary.write_text(
                '#!/usr/bin/env python3\nimport sys,os,json,pathlib\n'
                'cwd = pathlib.Path.cwd()\n'
                'link = pathlib.Path(os.environ["HOME"]) / ".config" / "cursor" / "auth.json"\n'
                f'pathlib.Path({str(record)!r}).write_text(json.dumps({{'
                '"args": sys.argv[1:], "env": dict(os.environ), '
                '"prompt": (cwd / "prompt.txt").read_text(), '
                '"instructions": (cwd / "instructions.txt").read_text(), '
                '"auth_link": link.is_symlink(), '
                '"auth_target": os.path.realpath(link)}))\n'
                'sys.stdout.write("cursor answer\\n")\n'
            )
            binary.chmod(0o755)
            env, auth = cursor_env(
                binary,
                NEB_LLM_CURSOR_MODEL='composer-2.5',
                NEB_LLM_SHIM_TOKEN='must-not-leak',
                HERMES_LLM_TOKEN='must-not-leak',
            )
            with patch.dict(os.environ, env):
                answer = generate('System instructions', 'p' * 150000, None, 10)
            call = json.loads(record.read_text())
            self.assertEqual(answer, 'cursor answer')
            self.assertEqual(len(call['prompt']), 150000)
            self.assertEqual(call['instructions'], 'System instructions')
            self.assertNotIn('p' * 100, ' '.join(call['args']))
            self.assertNotIn('--force', call['args'])
            self.assertNotIn('--yolo', call['args'])
            self.assertNotIn('--api-key', call['args'])
            self.assertIn('--trust', call['args'])
            self.assertEqual(call['args'][call['args'].index('--mode') + 1], 'ask')
            self.assertEqual(call['args'][call['args'].index('--sandbox') + 1], 'disabled')
            self.assertEqual(call['args'][call['args'].index('--model') + 1], 'composer-2.5')
            self.assertTrue(call['auth_link'])
            self.assertEqual(call['auth_target'], os.path.realpath(auth))
            self.assertNotIn('CURSOR_API_KEY', call['env'])
            self.assertNotIn('login-marker', json.dumps(call['env']))
            self.assertNotIn('NEB_LLM_SHIM_TOKEN', call['env'])
            self.assertNotIn('HERMES_LLM_TOKEN', call['env'])

    def test_image_stays_inside_the_workspace(self):
        from cursor_backend import generate
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            record = root / 'record.json'
            image = root / 'shot.png'
            image.write_bytes(b'png')
            binary = root / 'agent'
            binary.write_text(
                '#!/usr/bin/env python3\nimport sys,json,pathlib\n'
                'cwd = pathlib.Path.cwd()\n'
                f'pathlib.Path({str(record)!r}).write_text(json.dumps({{'
                '"args": sys.argv[1:], "image": (cwd / "image.png").read_bytes().decode()}))\n'
                'sys.stdout.write("saw image\\n")\n'
            )
            binary.chmod(0o755)
            env, _auth = cursor_env(binary)
            with patch.dict(os.environ, env):
                self.assertEqual(generate('system', 'prompt', str(image), 10), 'saw image')
            call = json.loads(record.read_text())
            self.assertEqual(call['image'], 'png')
            self.assertNotIn(str(image), call['args'])
            self.assertTrue(any('image.png' in arg for arg in call['args']))

    def test_failure_drops_partial_stdout(self):
        from cursor_backend import generate
        with tempfile.TemporaryDirectory() as td:
            binary = Path(td) / 'agent'
            binary.write_text('#!/usr/bin/env python3\nimport sys\nsys.stdout.write("partial\\n")\nsys.exit(1)\n')
            binary.chmod(0o755)
            env, _auth = cursor_env(binary)
            with patch.dict(os.environ, env):
                with self.assertRaisesRegex(RuntimeError, '^Cursor generation failed$'):
                    generate('system', 'prompt', None, 10)

    def test_timeout_terminates_the_agent(self):
        from cursor_backend import generate
        with tempfile.TemporaryDirectory() as td:
            record = Path(td) / 'pid'
            binary = Path(td) / 'agent'
            binary.write_text(
                '#!/usr/bin/env python3\nimport os,time,pathlib\n'
                f'pathlib.Path({str(record)!r}).write_text(str(os.getpid()))\n'
                'time.sleep(30)\n'
            )
            binary.chmod(0o755)
            env, _auth = cursor_env(binary)
            with patch.dict(os.environ, env):
                with self.assertRaisesRegex(RuntimeError, '^Cursor generation timed out$'):
                    generate('system', 'prompt', None, 1)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(record.read_text()), 0)

    def _request(self, fail=False):
        with patch.object(shim, 'BACKEND', 'cursor', create=True), patch.object(shim, 'TOKEN', 'test-bearer'), \
             patch.object(shim, 'call_cursor', create=True, side_effect=RuntimeError('failure') if fail else None, return_value='answer') as cursor, \
             patch.object(shim, 'call_claude') as claude, patch.object(shim, 'call_codex') as codex, \
             patch.object(shim, 'call_next') as nxt:
            server = ThreadingHTTPServer(('127.0.0.1', 0), shim.Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                health = json.load(urllib.request.urlopen(url + '/health'))
                self.assertEqual(health['primary'], 'cursor')
                self.assertEqual(health['fallback'], 'absent')
                self.assertEqual(health['next'], 'none')
                req = urllib.request.Request(
                    url + '/llm/generate',
                    json.dumps({'system': 's', 'prompt': 'p'}).encode(),
                    headers={'Authorization': 'Bearer test-bearer'},
                )
                try:
                    response = urllib.request.urlopen(req)
                except urllib.error.HTTPError as e:
                    response = e
                self.assertEqual(response.status, 502 if fail else 200)
                body = json.load(response)
                response.close()
                if not fail:
                    self.assertEqual(body['via'], 'cursor')
                    self.assertEqual(body['text'], 'answer')
                else:
                    self.assertNotIn('answer', json.dumps(body))
                cursor.assert_called_once()
                claude.assert_not_called()
                codex.assert_not_called()
                nxt.assert_not_called()
            finally:
                server.shutdown()
                server.server_close()

    def test_http_success_stays_on_cursor(self):
        self._request()

    def test_http_failure_cannot_fall_back(self):
        self._request(fail=True)

    def test_validate_accepts_a_login_file_without_an_api_key(self):
        from cursor_backend import validate
        with tempfile.TemporaryDirectory() as td:
            binary = Path(td) / 'agent'
            binary.write_text('#!/bin/sh\n')
            binary.chmod(0o755)
            env, _auth = cursor_env(binary)
            env.pop('CURSOR_API_KEY')
            with patch.dict(os.environ, env, clear=False):
                os.environ.pop('CURSOR_API_KEY', None)
                validate()
            env['NEB_LLM_CURSOR_AUTH_FILE'] = str(Path(td) / 'missing')
            with patch.dict(os.environ, env, clear=False):
                with self.assertRaisesRegex(RuntimeError, 'NEB_LLM_CURSOR_AUTH_FILE'):
                    validate()

    def test_google_caller_accepts_only_the_allowlisted_account(self):
        audience = 'https://neb-ops-gcp.tailb5dd6c.ts.net'
        email = 'claude-llm-shim@nebos-dev.iam.gserviceaccount.com'

        class Response:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return json.dumps(self.payload).encode()

        claims = {'aud': audience, 'email': email, 'email_verified': 'true'}
        with patch.object(shim.urllib.request, 'urlopen', return_value=Response(claims)) as opened:
            self.assertTrue(shim._google_caller('aaa.bbb.ccc', audience, {email}))
            self.assertFalse(shim._google_caller('not-a-jwt', audience, {email}))
            opened.assert_called_once()
        self.assertFalse(shim._google_caller('aaa.bbb.ccc', '', {email}))
        with patch.object(shim.urllib.request, 'urlopen', return_value=Response(
            {'aud': audience, 'email': 'other@example.com', 'email_verified': 'true'}
        )):
            self.assertFalse(shim._google_caller('aaa.bbb.ccc', audience, {email}))
        with patch.object(shim.urllib.request, 'urlopen', return_value=Response(
            {'aud': 'https://other.example', 'email': email, 'email_verified': 'true'}
        )):
            self.assertFalse(shim._google_caller('aaa.bbb.ccc', audience, {email}))
        with patch.object(shim.urllib.request, 'urlopen', return_value=Response(
            {'aud': audience, 'email': email, 'email_verified': 'false'}
        )):
            self.assertFalse(shim._google_caller('aaa.bbb.ccc', audience, {email}))


if __name__ == '__main__':
    unittest.main()
