#!/usr/bin/env python3
"""neb-llm-shim: the prompt reaches `claude -p` on stdin, never argv.

Run:  python3 -m unittest deploy/neb-llm-shim/test_neb_llm_shim.py -v

Linux caps a single argv element at 128 KiB. On 2026-09-03 the meeting-recap
path died inside this shim with `[Errno 7] Argument list too long` on a prompt
between that ceiling and MAX_PROMPT_CHARS. These tests pin the transport with a
fake `claude` on disk that records what it was given.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TMP = tempfile.TemporaryDirectory()
RECORD = Path(TMP.name) / "calls.jsonl"
FAKE = Path(TMP.name) / "claude"
FAKE.write_text(
    "#!/usr/bin/env python3\n"
    "import json, sys\n"
    "data = sys.stdin.read()\n"
    f"open({str(RECORD)!r}, 'a').write(json.dumps({{'argv': sys.argv[1:], 'stdin_len': len(data)}}) + '\\n')\n"
    "print('fake answer')\n"
)
FAKE.chmod(0o755)

os.environ["NEB_LLM_CLAUDE_BIN"] = str(FAKE)
os.environ.setdefault("NEB_LLM_CLAUDE_MODEL", "test-model")
sys.path.insert(0, str(HERE))
import neb_llm_shim  # noqa: E402


def _calls():
    return [json.loads(l) for l in RECORD.read_text().splitlines() if l.strip()]


class TestClaudeTransport(unittest.TestCase):
    def setUp(self):
        self.old_claude_bin = neb_llm_shim.CLAUDE_BIN
        self.old_claude_model = neb_llm_shim.CLAUDE_MODEL
        neb_llm_shim.CLAUDE_BIN = str(FAKE)
        neb_llm_shim.CLAUDE_MODEL = 'test-model'
        if RECORD.exists():
            RECORD.unlink()

    def tearDown(self):
        neb_llm_shim.CLAUDE_BIN = self.old_claude_bin
        neb_llm_shim.CLAUDE_MODEL = self.old_claude_model

    def test_prompt_travels_on_stdin_not_argv(self):
        prompt = "Speaker A: we discussed the roadmap and the budget. " * 6000  # ~300 KB
        out = neb_llm_shim.call_claude("be terse", prompt, token="tok")
        self.assertEqual(out, "fake answer")
        call = _calls()[0]
        self.assertEqual(call["argv"][:3], ["-p", "--model", "test-model"])
        self.assertIn("--system-prompt", call["argv"])
        self.assertEqual(call["argv"][call["argv"].index("--system-prompt") + 1], "be terse")
        self.assertNotIn(prompt, call["argv"], "the prompt must not be an argv element")
        self.assertEqual(call["stdin_len"], len(prompt))

    def test_no_system_prompt_means_no_flag(self):
        neb_llm_shim.call_claude("", "hello", token="tok")
        self.assertNotIn("--system-prompt", _calls()[0]["argv"])

    def test_missing_token_fails_before_spawning(self):
        with self.assertRaises(neb_llm_shim.UpstreamError):
            neb_llm_shim.call_claude("", "hello", token="")
        self.assertFalse(RECORD.exists())

    def test_run_without_input_keeps_stdin_closed(self):
        neb_llm_shim._run([str(FAKE), "--probe"], 10)
        self.assertEqual(_calls()[0], {"argv": ["--probe"], "stdin_len": 0})


class TestHealth(unittest.TestCase):
    """GET /health is unauthenticated, so it must describe legs, not accounts."""

    def setUp(self):
        self._saved = {k: getattr(neb_llm_shim, k) for k in
                       ("CLAUDE_BIN", "CLAUDE_TOKEN_PRIMARY", "CLAUDE_TOKEN_BACKUP",
                        "HERMES_PY", "NEXT_URL", "TOKEN", "BACKEND")}
        neb_llm_shim.CLAUDE_BIN = str(FAKE)
        neb_llm_shim.BACKEND = "claude"

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(neb_llm_shim, k, v)

    def _get_health(self):
        from http.server import ThreadingHTTPServer
        import threading
        import urllib.request
        srv = ThreadingHTTPServer(("127.0.0.1", 0), neb_llm_shim.Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            url = f"http://127.0.0.1:{srv.server_address[1]}/health"
            with urllib.request.urlopen(url, timeout=10) as res:
                return res.status, json.loads(res.read().decode())
        finally:
            srv.shutdown()
            srv.server_close()

    def test_primary_follows_the_claude_leg_not_hermes(self):
        neb_llm_shim.HERMES_PY = ""  # the retired Codex leg is not configured on the box
        neb_llm_shim.CLAUDE_TOKEN_PRIMARY = "tok-a"
        neb_llm_shim.CLAUDE_TOKEN_BACKUP = "tok-b"
        neb_llm_shim.NEXT_URL = ""
        status, body = self._get_health()
        self.assertEqual(status, 200)
        self.assertEqual(body, {"status": "ok", "primary": "claude-admin",
                                "fallback": "claude-backup", "next": "none"})

    def test_missing_tokens_or_cli_report_unconfigured(self):
        neb_llm_shim.HERMES_PY = "/usr/bin/python3"  # set, and still irrelevant
        neb_llm_shim.CLAUDE_TOKEN_PRIMARY = ""
        neb_llm_shim.CLAUDE_TOKEN_BACKUP = ""
        _, body = self._get_health()
        self.assertEqual((body["primary"], body["fallback"]), ("unconfigured", "absent"))

        neb_llm_shim.CLAUDE_TOKEN_PRIMARY = "tok-a"
        neb_llm_shim.CLAUDE_TOKEN_BACKUP = "tok-b"
        neb_llm_shim.CLAUDE_BIN = ""
        _, body = self._get_health()
        self.assertEqual((body["primary"], body["fallback"]), ("unconfigured", "absent"))

    def test_health_carries_no_account_identity_and_needs_no_bearer(self):
        neb_llm_shim.TOKEN = "shim-bearer"  # auth on for POST; /health stays open
        neb_llm_shim.CLAUDE_TOKEN_PRIMARY = "tok-a"
        neb_llm_shim.CLAUDE_TOKEN_BACKUP = "tok-b"
        status, body = self._get_health()
        self.assertEqual(status, 200)
        raw = json.dumps(body)
        self.assertNotIn("@", raw)
        self.assertNotIn("org", raw)
        self.assertNotIn("tok-", raw)
        self.assertEqual(set(body), {"status", "primary", "fallback", "next"})


if __name__ == "__main__":
    unittest.main()
