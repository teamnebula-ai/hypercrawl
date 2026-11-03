"""Contract checks for the production serve bundle (REVIEW-D)."""
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
BUILD = ROOT / "deploy" / "build-serve.mjs"
OUT = ROOT / "packages" / "cli" / "dist" / "serve.mjs"


class BuildServeContractTests(unittest.TestCase):
    def test_build_script_exists_and_is_wired(self):
        self.assertTrue(BUILD.is_file())
        package = (ROOT / "package.json").read_text()
        self.assertIn('"build:serve": "node deploy/build-serve.mjs"', package)
        startup = (ROOT / "deploy" / "gcp" / "vm-startup.sh").read_text()
        self.assertIn("npm run build:serve", startup)
        self.assertIn("packages/cli/dist/serve.mjs", startup)

    @unittest.skipUnless((ROOT / "node_modules" / "esbuild").is_dir(), "requires npm install")
    def test_build_serve_emits_node_runnable_help(self):
        subprocess.check_call(["node", str(BUILD)], cwd=ROOT)
        self.assertTrue(OUT.is_file())
        shebang = OUT.read_text(encoding="utf-8", errors="replace").splitlines()[0]
        self.assertEqual(shebang, "#!/usr/bin/env node")
        help_out = subprocess.check_output(
            ["node", str(OUT), "--help"], cwd=ROOT, text=True
        )
        self.assertIn("hypercrawl <command>", help_out)
        self.assertNotIn("--import tsx", help_out)


if __name__ == "__main__":
    unittest.main()
