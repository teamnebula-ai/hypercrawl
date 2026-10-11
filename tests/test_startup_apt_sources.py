"""Startup must not depend on Caddy's Cloudsmith apt repository.

On 2026-10-11 dl.cloudsmith.io answered 402 Payment Required, so the stale
caddy-stable.list on the production VM failed the first apt-get update and
the reviewed deploy path stopped before it touched the release.
"""
from pathlib import Path
import subprocess
import tempfile
import unittest

STARTUP = Path(__file__).resolve().parents[1] / "deploy" / "gcp" / "vm-startup.sh"


class StartupAptSourcesTests(unittest.TestCase):
    def setUp(self):
        self.source = STARTUP.read_text()

    def test_no_third_party_caddy_repository(self):
        self.assertNotIn("cloudsmith", self.source)

    def test_retired_sources_drop_before_first_apt_update(self):
        drop = self.source.index("\ndrop_retired_apt_sources\n")
        first_update = self.source.index("\napt-get update")
        self.assertLess(drop, first_update)

    def test_drop_removes_stale_caddy_source_and_key(self):
        function = self.source.split("# Begin retired apt sources.", 1)[1].split("# End retired apt sources.", 1)[0]
        with tempfile.TemporaryDirectory() as root:
            sources = Path(root, "etc/apt/sources.list.d")
            keyrings = Path(root, "usr/share/keyrings")
            sources.mkdir(parents=True)
            keyrings.mkdir(parents=True)
            stale = sources / "caddy-stable.list"
            key = keyrings / "caddy-stable-archive-keyring.gpg"
            kept = sources / "nodesource.list"
            for path in (stale, key, kept):
                path.write_text("fixture\n")

            subprocess.run(["bash", "-c", "set -euo pipefail\n" + function + '\ndrop_retired_apt_sources "$1"', "fixture", root], check=True)

            self.assertFalse(stale.exists())
            self.assertFalse(key.exists())
            self.assertTrue(kept.exists())

    def test_drop_is_idempotent_when_nothing_is_present(self):
        function = self.source.split("# Begin retired apt sources.", 1)[1].split("# End retired apt sources.", 1)[0]
        with tempfile.TemporaryDirectory() as root:
            subprocess.run(["bash", "-c", "set -euo pipefail\n" + function + '\ndrop_retired_apt_sources "$1"', "fixture", root], check=True)


if __name__ == "__main__":
    unittest.main()
