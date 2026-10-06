"""Exercise startup release preparation in disposable Linux as root."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

STARTUP = Path(__file__).resolve().parents[1] / "gcp" / "vm-startup.sh"

@unittest.skipUnless(os.geteuid() == 0 and Path("/run").is_dir(), "requires disposable Linux root")
class RootReleaseTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="hypercrawl-release-test.", dir="/run"))
        self.addCleanup(shutil.rmtree, self.base)
        source = STARTUP.read_text()
        self.function = source.split("# Begin root release preparation.", 1)[1].split("\n", 1)[1].split("# End root release preparation.", 1)[0]
        self.repo = self.base / "remote"
        self.repo.mkdir()
        self.git("init", "--quiet")
        self.git("config", "user.name", "Synthetic Test")
        self.git("config", "user.email", "fixture@example.invalid")
        (self.repo / "install.sh").write_text("printf trusted > \"$1\"\n")
        self.git("add", ".")
        self.git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture")
        self.commit = self.git("rev-parse", "HEAD").strip()

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True)

    def prepare(self, pin=None, base=None, url=None, after=""):
        command = "set -euo pipefail\n" + self.function + "\nprepare_root_release \"$1\" \"$2\" \"$3\"\n" + after
        return subprocess.run(["bash", "-c", command, "fixture", url or str(self.repo), self.commit if pin is None else pin, str(base or self.base)], text=True, capture_output=True)

    def test_pin_survives_remote_advancement_and_cleans_stage(self):
        (self.repo / "install.sh").write_text("printf changed > \"$1\"\n")
        self.git("add", ".")
        self.git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "advance")
        marker = self.base / "marker"
        result = self.prepare(after=f'bash "$ROOT_RELEASE_DIR/install.sh" "{marker}"\nprintf "%s" "$HYPERCRAWL_RELEASE_COMMIT"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, self.commit)
        self.assertEqual(marker.read_text(), "trusted")
        self.assertEqual(list(self.base.glob("hypercrawl-root-release.*")), [])

    def test_head_resolves_once_without_configured_pin(self):
        result = self.prepare(pin="", after='printf "%s" "$HYPERCRAWL_RELEASE_COMMIT"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, self.commit)

    def test_complete_bundle_supplies_the_pinned_release(self):
        bundle = self.base / "release.bundle"
        self.git("bundle", "create", str(bundle), "HEAD")
        result = self.prepare(url=str(bundle), after='printf "%s" "$HYPERCRAWL_RELEASE_COMMIT"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, self.commit)
        startup = STARTUP.read_text()
        self.assertIn('fetch --depth=1 "${REPO_URL}" "${HYPERCRAWL_RELEASE_COMMIT}"', startup)

    def test_runtime_tamper_cannot_replace_privileged_source(self):
        runtime = self.base / "runtime"
        runtime.mkdir()
        (runtime / "install.sh").write_text("exit 91\n")
        marker = self.base / "marker"
        result = self.prepare(after=f'bash "$ROOT_RELEASE_DIR/install.sh" "{marker}"\nstat -c "%u:%a" "$ROOT_RELEASE_DIR"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(marker.read_text(), "trusted")
        self.assertEqual(result.stdout.strip(), "0:700")

    def test_bad_pin_rejects_before_staging(self):
        for pin in ("main", "a" * 41, "-" * 40):
            with self.subTest(pin=pin):
                result = self.prepare(pin=pin)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("full Git object ID", result.stderr)
        self.assertEqual(list(self.base.glob("hypercrawl-root-release.*")), [])

    def test_missing_commit_cleans_failed_fetch(self):
        result = self.prepare(pin="1" * 40)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("fatal:", result.stderr)
        self.assertEqual(list(self.base.glob("hypercrawl-root-release.*")), [])

    def test_symlink_or_writable_staging_ancestor_is_rejected(self):
        link = self.base / "link"
        link.symlink_to(self.base, target_is_directory=True)
        result = self.prepare(base=link)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("canonical", result.stderr)
        parent = self.base / "writable"
        parent.mkdir(mode=0o777)
        parent.chmod(0o777)
        child = parent / "child"
        child.mkdir()
        result = self.prepare(base=child)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ancestors", result.stderr)

    def test_credential_url_rejects_before_git(self):
        result = self.prepare(url="https://fixture:placeholder@example.invalid/repo.git")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must not contain credentials", result.stderr)
        self.assertEqual(list(self.base.glob("hypercrawl-root-release.*")), [])

class StartupContractTests(unittest.TestCase):
    def test_privileged_tools_use_release_and_runtime_uses_same_pin(self):
        source = STARTUP.read_text()
        self.assertIn('( cd "${ROOT_RELEASE_DIR}" && npm ci --ignore-scripts )', source)
        self.assertIn('"${ROOT_RELEASE_DIR}/node_modules/playwright/cli.js" install-deps chromium', source)
        self.assertNotIn('cd "${REPO_DIR}" && npx playwright install-deps', source)
        self.assertIn('checkout --detach "${HYPERCRAWL_RELEASE_COMMIT}"', source)
        self.assertIn('status --porcelain --untracked-files=normal', source)
        self.assertLess(source.index('systemctl stop hypercrawl.service'), source.index('checkout --detach'))
        for artifact in ("hypercrawl-memory-safety.conf", "network-watchdog.sh", "hypercrawl-network-watchdog.service", "hypercrawl-network-watchdog.timer"):
            self.assertIn(f'"${{ROOT_RELEASE_DIR}}/deploy/gcp/{artifact}"', source)

if __name__ == "__main__":
    unittest.main()
