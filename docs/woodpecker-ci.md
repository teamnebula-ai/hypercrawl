# Woodpecker validation

The pipeline mirrors the core GitHub CI commands using Node 22, which matches better-sqlite3 ABI 127. It runs TypeScript, the Python operator checks, Chromium-backed Vitest tests, database tests, and SearXNG checks. Node and Docker service images are pinned for Linux ARM64, the platform verified so far. Existing GitHub CI and CodeQL stay enabled during the pilot.

## Isolated runtime

The pipeline requests the agent label `runtime=isolated-docker` and uses a privileged Docker-in-Docker service. It must run on a dedicated disposable Linux VM, with no personal home-directory mounts, deployment credentials or unrelated workloads. Do not mark the repository trusted on the shared Mac agent. Server-side isolated agent routing and the necessary administrator trust decision are still pending. Until those are configured, this is a locally verified pilot, not an operational server replacement.

Testcontainers receives `DOCKER_HOST=tcp://docker:2375` and `TESTCONTAINERS_HOST_OVERRIDE=docker`, so its disposable databases are actually started. The daemon is reachable only on the workflow network; its port is not published on the host. Ryuk is disabled because its sidecar fails to start in this nested runtime. Cleanup instead happens when Woodpecker removes the entire disposable Docker daemon and all containers inside it. No database test is disabled by this setting.

## Local execution

On the isolated Linux ARM64 host, with Docker and Woodpecker CLI 3.20.1 installed, run from a checkout containing the source you intend to validate:

```sh
woodpecker-cli lint --strict .woodpecker.yaml
woodpecker-cli exec --local --repo-path "$PWD" --repo-trusted-security .woodpecker.yaml
```

The trust flag permits the privileged service for this local execution. Use it only on the isolated host described above. No Woodpecker API token or production credentials are needed. A successful local run does not create a GitHub check result. If the isolated runtime is unavailable, use the repository's documented local checks and report any missing database or browser coverage.

## Verification

The complete command sequence passed in an isolated ARM64 Colima VM: 322 Vitest files passed, five skipped; 4,054 tests passed, 14 skipped, zero failed. TypeScript, Python operator and shim tests, SearXNG tests and shell syntax validation also passed. Adding the server routing label is schema-validated; server execution remains pending.
