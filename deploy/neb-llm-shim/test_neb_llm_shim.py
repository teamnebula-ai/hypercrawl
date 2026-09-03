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
        if RECORD.exists():
            RECORD.unlink()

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


if __name__ == "__main__":
    unittest.main()
