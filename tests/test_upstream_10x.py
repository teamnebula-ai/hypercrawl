"""Real Git histories, with a local stand-in for GitHub's signed commit API."""
import base64
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts.ci import upstream_10x as sync


class UpstreamTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(work.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "test")
        self.git("config", "user.email", "test@example.invalid")
        self.base = self.commit("shared", "v1")
        self.target = self.commit("private", "only in destination")
        self.git("update-ref", "refs/remotes/origin/main", self.target)
        self.git("switch", "-qc", "source", self.base)
        self.head = self.commit("shared", "v2")

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True).strip()

    def commit(self, path, value):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(value)
        self.git("add", path)
        self.git("commit", "--no-gpg-sign", "-qm", "test")
        return self.git("rev-parse", "HEAD")

    def test_rebase_preserves_private_files_and_updates_in_place(self):
        with patch.object(sync, "publish") as publish:
            sync.forward("pr-12", self.base, self.head)
            branch, parent, source, changes, new = publish.call_args.args
            self.assertEqual((branch, parent, source, new),
                             ("upstream/10x/pr-12", self.target, self.head, True))
            self.assertEqual(changes, {"deletions": [], "additions": [
                {"path": "shared", "contents": base64.b64encode(b"v2").decode()}]})
            self.git("switch", "-q", "main")
            self.commit("shared", "v2")
            self.git("commit", "--no-gpg-sign", "--amend", "-qm", sync.message(branch, self.head))
            old = self.git("rev-parse", "HEAD")
            self.git("update-ref", "refs/remotes/origin/" + branch, old)
            publish.reset_mock()
            sync.forward("pr-12", self.base, self.head)
            publish.assert_not_called()
            self.git("switch", "-q", "source")
            update = self.commit("shared", "v3")
            sync.forward("pr-12", self.base, update)
            self.assertEqual(publish.call_args.args[1:3], (old, update))
            self.assertFalse(publish.call_args.args[-1])

    def test_conflict_or_human_edit_does_not_overwrite_work(self):
        with patch.object(sync, "publish") as publish:
            self.git("update-ref", "refs/remotes/origin/upstream/10x/pr-1", self.head)
            with self.assertRaises(RuntimeError):
                sync.forward("pr-1", self.base, self.head)
            self.git("switch", "-q", "main")
            conflict = self.commit("shared", "private implementation")
            self.git("update-ref", "refs/remotes/origin/main", conflict)
            with self.assertRaises(RuntimeError):
                sync.forward("pr-2", self.base, self.head)
            publish.assert_not_called()

    def test_workflow_change_is_never_forwarded(self):
        dangerous = self.commit(".github/workflows/demo.yml", "example")
        with patch.object(sync, "publish") as publish, self.assertRaises(RuntimeError):
            sync.forward("pr-3", self.base, dangerous)
        publish.assert_not_called()

    def test_reverted_source_change_removes_only_the_previous_addition(self):
        self.git("switch", "-q", "main")
        self.commit("extra", "v1")
        branch = "upstream/10x/pr-7"
        self.git("commit", "--no-gpg-sign", "--amend", "-qm", sync.message(branch, self.head))
        self.git("update-ref", "refs/remotes/origin/" + branch, "HEAD")
        with patch.object(sync, "publish") as publish:
            sync.forward("pr-7", self.base, self.base)
            self.assertEqual(publish.call_args.args[3],
                             {"deletions": [{"path": "extra"}], "additions": []})

    def test_invalid_destination_and_no_changes(self):
        with patch.object(sync, "publish") as publish:
            with self.assertRaises(ValueError):
                sync.forward("../main", self.base, self.head)
            sync.forward("main", self.base, self.base)
            publish.assert_not_called()
