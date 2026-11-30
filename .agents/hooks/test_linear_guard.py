"""Smoke test for the vendored Linear PR guard in this repository.

Copied here by teamnebula-ai/tmn-skills `hooks/install-linear-pr.py --vendor` as
`.agents/hooks/test_linear_guard.py`. The full suite lives in tmn-skills (`hooks/test_linear_pr.py`).
Run: python3 -m unittest discover -s .agents/hooks -p 'test_*.py'
"""
import importlib.util
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
spec = importlib.util.spec_from_file_location("linear_pr", HERE / "linear-pr.py")
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)

NO_TICKET = "gh pr create --title x --body 'no ticket'"
TICKET = "gh pr create --title x --body 'Refs ENG-123'"


class VendoredGuardTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(patch.stopall)
        remote = subprocess.CompletedProcess([], 0, "https://github.com/teamnebula-ai/example.git\n")
        patch.object(hook.subprocess, "run", return_value=remote).start()
        patch.object(hook, "verify_issues", side_effect=hook.LinearNotConfigured).start()
        self.login = patch.object(hook, "session_login", return_value=self.owner()).start()

    def owner(self):
        return (hook.CONFIG.get("only_github_logins") or ["someone"])[0]

    def check(self, command):
        return hook.check({"cwd": str(ROOT), "tool_input": {"command": command}})

    def test_config_keeps_teammates_and_keyless_machines_unblocked(self):
        self.assertEqual(hook.CONFIG.get("verify"), "when-configured")

    def test_a_gated_session_needs_the_ticket_line_and_the_line_is_enough_without_a_key(self):
        self.assertIn("Refs ENG-123", self.check(NO_TICKET))
        self.assertIsNone(self.check(TICKET))

    def test_other_people_and_other_commands_pass(self):
        self.assertIsNone(self.check("git status"))
        if hook.CONFIG.get("only_github_logins"):
            self.login.return_value = "not-on-the-list"
            self.assertIsNone(self.check(NO_TICKET))

    def test_every_registered_hook_points_at_the_vendored_script(self):
        # A repo that git-ignores one tool's settings folder has no hook file for that tool.
        found = [name for name in (".cursor/hooks.json", ".claude/settings.json", ".codex/hooks.json")
                 if (ROOT / name).is_file() and "linear-pr.py" in (ROOT / name).read_text()]
        self.assertTrue(found, "no hook file registers the guard")
        for name in found:
            text = (ROOT / name).read_text()
            json.loads(text)
            self.assertIn(".agents/hooks/linear-pr.py", text, name)


if __name__ == "__main__":
    unittest.main()
