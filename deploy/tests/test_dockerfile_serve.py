"""Cloud Run image contract: multi-stage build, compiled serve bundle, SIGTERM drain."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOCKERFILE = ROOT / "Dockerfile"


def stages(source: str) -> dict[str, str]:
    """Map each `FROM ... AS name` stage to its body."""
    parts = re.split(r"^FROM\s+", source, flags=re.MULTILINE)[1:]
    out = {}
    for part in parts:
        header, _, body = part.partition("\n")
        match = re.search(r"\bAS\s+(\S+)", header, flags=re.IGNORECASE)
        out[match.group(1) if match else header.strip()] = body
    return out


class DockerfileServeContractTests(unittest.TestCase):
    def setUp(self):
        self.source = DOCKERFILE.read_text()
        self.stages = stages(self.source)

    def test_multi_stage_layout(self):
        self.assertEqual(list(self.stages), ["build", "prod-deps", "runtime"])
        # The runtime is the last stage, so a plain `docker build` produces it.
        self.assertTrue(self.source.rstrip().endswith('CMD ["node", "packages/cli/dist/serve.mjs", "serve", "--transport", "http"]'))

    def test_build_stage_typechecks_and_bundles(self):
        build = self.stages["build"]
        self.assertIn("npm ci --ignore-scripts --include=dev", build)
        self.assertIn("npm run typecheck && npm run build:serve", build)
        self.assertNotIn("tsx packages/cli/src/index.ts serve", self.source)

    def test_runtime_has_no_dev_dependencies_or_sources(self):
        deps = self.stages["prod-deps"]
        self.assertIn("npm ci --ignore-scripts --omit=dev", deps)
        runtime = self.stages["runtime"]
        self.assertNotIn("--include=dev", runtime)
        self.assertNotIn("COPY . .", runtime)
        self.assertNotIn("npm run", runtime)
        self.assertIn("COPY --from=prod-deps /app/node_modules ./node_modules", runtime)
        # The whole dist dir: serve.mjs, its lazy chunks and office-parse.mjs.
        self.assertIn("COPY --from=build /app/packages/cli/dist/ packages/cli/dist/", runtime)

    def test_runtime_ships_chromium_xvfb_tini_as_non_root(self):
        runtime = self.stages["runtime"]
        self.assertIn("playwright install --with-deps chromium", runtime)
        self.assertIn("PLAYWRIGHT_BROWSERS_PATH=/ms-playwright", runtime)
        for package in ("tini", "xvfb"):
            self.assertRegex(runtime, rf"apt-get install[^\n]*\b{package}\b")
        user = re.findall(r"^USER\s+(\S+)", runtime, flags=re.MULTILINE)
        self.assertTrue(user and user[-1] not in ("root", "0"))

    def test_health_check_probes_liveness(self):
        runtime = self.stages["runtime"]
        self.assertIn("HEALTHCHECK", runtime)
        self.assertIn("/healthz", runtime)

    def test_sigterm_reaches_node(self):
        self.assertIn('ENTRYPOINT ["/usr/bin/tini", "--", "/app/deploy/docker-entrypoint.sh"]', self.source)
        self.assertNotIn('"sh", "-c"', self.source)
        entrypoint = (ROOT / "deploy" / "docker-entrypoint.sh").read_text()
        # Node must replace the shell (exec) as the last step, with Xvfb in the background.
        self.assertTrue(entrypoint.rstrip().endswith('exec "$@"'))
        self.assertIn("-nolisten tcp >/dev/null 2>&1 &", entrypoint)
        self.assertIn("COPY deploy/docker-entrypoint.sh deploy/docker-entrypoint.sh", self.stages["runtime"])


if __name__ == "__main__":
    unittest.main()
