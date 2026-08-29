---
type: concept
title: Deployment and the LLM failover chain
description: Production topology on GCP, the generic systemd install, LLM provider selection/failover, and testing conventions
tags: [operations, deploy, gcp, llm, failover, testing]
timestamp: 2026-08-29
---

## Production deploy: GCP GCE VM

`hypercrawl-vm` is the production host (per the repo README's status line). Provisioning is two
scripts documented in `deploy/gcp/README.md`:

- **`deploy/gcp/bootstrap.sh`** — one-time: creates a GCP + Firebase project, a static IP, a
  firewall opening `:443`/`:80`, a service account, and a Debian 12 `e2-medium` GCE VM.
- **`deploy/gcp/vm-startup.sh`** — self-configures the VM on boot: installs Node 20, Chromium +
  Xvfb (headful browser automation needs a display even "headless"), Caddy as a reverse proxy with
  automatic TLS (`:443 -> 127.0.0.1:9967`), and a system-level `hypercrawl.service`
  (`deploy/hypercrawl.service`) running `xvfb-run ... serve --transport http`.

Auth on this deploy is gated by Firebase Auth ID tokens (`Authorization: Bearer <token>`, minted
locally via `hypercrawl auth token`); secrets (`ANTHROPIC_API_KEY`, authenticated sessions) live in
GCP Secret Manager, authored via `hypercrawl auth save` + `hypercrawl auth push`.

**Update runbook** (both this and the generic install below): `git fetch && git reset --hard
origin/main`, `npm install` (if dependencies changed), `npx playwright install chromium` (if
Playwright was bumped — easy to forget, and the service will fail to launch a browser without it),
`systemctl restart hypercrawl.service`, then verify with `curl 127.0.0.1:9967/health`. Logs via
`journalctl -u hypercrawl.service -f`.

## Generic install (any Ubuntu box)

`deploy/README.md` + `deploy/install.sh` + `deploy/hypercrawl.service` cover a simpler path: a
systemd **user** unit (`ExecStart=npx tsx packages/cli/src/index.ts serve --transport http`), env
loaded from `~/.config/hypercrawl/env`, requiring `loginctl enable-linger` so the user unit survives
logout. No Firebase/GCP dependency — this is the path for embedding hypercrawl next to another
application (e.g. as EngageMate does, sharing its Postgres database — see
[Data model](../data-models/schema.md)).

## The LLM failover chain

`HYPERCRAWL_LLM_PROVIDER` selects how the DOM agent (ladder tier 3), toolgen (`hypercrawl generate`),
and the CLI's `agent`/`generate` commands resolve an LLM:

| Value | Behavior |
|---|---|
| unset / unrecognized | Direct Anthropic (`ANTHROPIC_API_KEY`) |
| `hermes` | Hermes only (`HERMES_LLM_URL`); a failure fails the tier — no fallback |
| `auto` | Shim chain primary → local Claude Code CLI fallback |

```mermaid
flowchart LR
  client["hypercrawl process<br/>(mcp-server / toolgen / cli agent)"] -->|"POST HERMES_LLM_URL"| shim1["neb-ops-gcp shim<br/>Codex -> local Claude"]
  shim1 -->|"NEXT_URL forward (imageB64, one hop max)"| shim2["src-llm-shim on screddy-consult<br/>Claude only"]
  client -.->|"only if the whole chain above throws"| cli["local Claude Code CLI\n(claude -p subprocess)"]
```

**The chain lives in the shim, not in every client** (`deploy/neb-llm-shim/`): each shim tries its
own local backends in order, and — when `NEB_LLM_NEXT_URL` is set — forwards the request verbatim
to the next shim, returning `via: "next:<leg>"` so a served-by-forward response is never silent. A
forwarded request carries `x-neb-llm-forwarded: 1` and is never forwarded again, capping the chain at
one hop so a misconfigured `NEXT_URL` can't cycle. This means a hypercrawl client keeps exactly
**one** fallback of its own — the local Claude CLI — for the one failure the shim can't cover: the
shim being unreachable at all.

`model-failover.ts`'s wrapper around the two `auto` legs **latches** after the primary throws once,
so a multi-step run doesn't re-pay the dead backend's timeout on every step (a DNS timeout was
observed at ~25s; across `maxSteps` that's minutes of pure latency otherwise). It logs the failover
to stderr (a silent fallback means nobody learns the primary died until the fallback breaks too) and
rethrows the *primary's* error if both legs fail, since that names the backend the operator actually
configured. The latch is per-model-instance, and models are resolved per run, so a recovered primary
is picked up on the next run.

### Why the CLI fallback, not the raw Anthropic API

`model-claude-cli.ts` spawns `claude -p` as a local subprocess rather than calling the Messages API
directly. This is deliberate, not a stopgap: a `CLAUDE_CODE_OAUTH_TOKEN` (`sk-ant-oat01-...`)
authenticates the CLI but returns `401` against the raw Messages API, and `hypercrawl-vm` has a
working CLI login but no separate `sk-ant-api03-...` key. It reuses `buildHermesPrompt`/
`parseHermesAction` from `model-hermes.ts` (the CLI has no more of a native tool-use channel than
Hermes's HTTP endpoint), but uses the CLI's native `--system-prompt` flag rather than folding system
text into the prompt — folding it in previously caused Claude to correctly refuse a
`[SYSTEM INSTRUCTIONS]`-labelled block inside user content as a prompt injection.

`HYPERCRAWL_VISION_PROVIDER=claude-cli` applies the same substitution to the vision (computer-use)
rung — see [Browser automation](../workflows/browser-automation.md) for the transport-level detail
(`vision-transport-claude-cli.ts` scopes filesystem reads to a fresh temp dir per step, since
screenshots are attacker-influenced content an on-screen injection could otherwise use to exfiltrate
host files through a bare `Read` allow).

## Testing conventions

`package.json`'s `test` script is plain `vitest run`, and `vitest.config.ts` includes
`packages/**/src/**/*.test.ts` — a glob that also matches the repo's five `*.smoke.test.ts` files
(real-browser Puppeteer/vision tests in `agent`/`core`), so **smoke tests run by default** under
`npm test`. They don't skip at the runner level; instead each one self-guards internally
(`describe.skipIf(!INSTALLED)` / `it.skipIf(!HEADFUL_OK)`), checking whether the real browser binary
and a display are actually available before attempting a live run. The only CI workflow present
(`.github/workflows/codeql.yml`) runs CodeQL static analysis (javascript-typescript,
security-extended queries) on push/PR to `main` — there is currently no CI workflow that runs the
vitest suite at all.

## Backlog
- No CI test workflow currently exists; if one is added, the `.smoke.test.ts` self-skip convention
  above means it can likely reuse the default `npm test` invocation as-is on a headless runner.
