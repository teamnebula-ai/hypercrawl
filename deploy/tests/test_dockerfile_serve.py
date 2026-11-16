"""Cloud Run image must start the compiled serve bundle (REVIEW-D parity)."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOCKERFILE = ROOT / "Dockerfile"


class DockerfileServeContractTests(unittest.TestCase):
    def test_image_builds_and_runs_compiled_serve(self):
        source = DOCKERFILE.read_text()
        self.assertIn("npm run typecheck && npm run build:serve", source)
        self.assertIn("packages/cli/dist/serve.mjs", source)
        self.assertNotIn("tsx packages/cli/src/index.ts serve", source)


if __name__ == "__main__":
    unittest.main()
