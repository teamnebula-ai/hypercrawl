# neb-llm-shim

Serves HyperCrawl's `/llm/generate` contract from Team Nebula's Hermes instance,
with the Claude CLI as fallback. Runs on `neb-ops-gcp` (project `teamnebula-ai`,
zone `us-east5-a`) as the systemd **user** unit `neb-llm-shim.service`.

## Why it exists

`model-hermes.ts` POSTs `{system, prompt, model?, maxTokens}` to
`${HERMES_LLM_URL}/llm/generate` and reads `{"text": "..."}`.

Nothing served that. Hermes registers no HTTP LLM route, and `hermes proxy`
fronts only the `nous` and `xai` upstreams — **not `openai-codex`**, which is the
provider the TMN box is logged into. So the Codex session cannot be proxied and
must be driven through the CLI's one-shot `-z` mode. This process is that adapter.

The endpoint it replaces lived on `neb-brain-hostinger`, decommissioned
2026-08-21. Nothing implementing it survived there, so this is a reimplementation
against the contract, not a port.

## Wiring

```
hypercrawl-vm  --HTTPS-->  neb-ops-gcp Funnel /llm  -->  127.0.0.1:8646 (this)
meeting-recap  --local-->  127.0.0.1:8646 (via hermes-remote)
                                                          |-- primary : claude -p  (admin@teamnebula.ai token)
                                                          |-- fallback: claude -p  (backup token, NEB_LLM_CLAUDE_TOKEN_BACKUP)
                                                          `-- next    : forward once to NEB_LLM_NEXT_URL, if set
```

The chain has been two Claude legs on two different accounts since 2026-08-27
(the box was hand-patched then; this repo caught up on 2026-09-03). The Codex
leg (`call_hermes`) is still in the file but nothing calls it: the box is not
logged into Codex any more, and `HERMES_PY` no longer affects the health payload.

### Prompt transport

The Claude legs hand the prompt to `claude -p` **on stdin**, never argv. Linux
caps one argv element at 128 KiB; a two-hour meeting transcript is about 100 KB
before its writing spec, and on 2026-09-03 the recap path died here with
`[Errno 7] Argument list too long` for every prompt between that ceiling and
`MAX_PROMPT_CHARS`. `claude -p` with no positional prompt reads it from stdin
(verified on the box with a 140K-character prompt). The system prompt stays on
argv (`--system-prompt`): it is short. `MAX_PROMPT_CHARS` (default 200,000)
remains as the request-body ceiling and answers 413.

Tailscale Funnel **strips the path prefix**, so `HERMES_LLM_URL` is the `/llm`
base and the backend sees `/llm/generate`:

```
HYPERCRAWL_LLM_PROVIDER=hermes
HERMES_LLM_URL=https://neb-ops-gcp.tailb5dd6c.ts.net/llm
HERMES_LLM_TOKEN=<shim bearer>
```

## Scope — do not point bulk work at this

One CLI process is spawned per request; a measured round trip is **~10s**. That
is fine for the agent tier (a few calls per page, bounded by `maxSlotSeconds`).
It is not viable for classifying tens of thousands of rows: spawn overhead
dominates and a single OAuth session serialises. Use a batch API for that.

## Operating

- Config: `~/neb-llm-shim/shim.env` (0600, contains the bearer token)
- `systemctl --user status neb-llm-shim`
- `curl -s localhost:8646/health` → `{status, primary, fallback, next}`. It needs no
  bearer, so it reports structure only: `primary` is `claude-admin` or
  `unconfigured`, `fallback` is `claude-backup` or `absent`, each true exactly
  when the Claude CLI is installed and that leg has its token. It never names the
  account, email or org behind a leg; an earlier revision did, to anyone who could
  reach the port.
- Responses carry `via` (`claude-admin` | `claude-backup` | `next:<leg>`) so a
  silent failover is visible; the previous outage went unnoticed for five days
  precisely because nothing surfaced which backend was serving.
- Tests: `python3 -m unittest deploy/neb-llm-shim/test_neb_llm_shim.py -v` pins
  the stdin transport with a fake `claude` on disk.

## Credentials

Both legs are `claude -p`, authenticated **headlessly** by a setup token in
`shim.env`. `call_claude` refuses to run a leg whose token is empty rather than
fall back to whatever token the environment happens to hold, so each leg always
bills the account it names.

- **Primary (`claude-admin`):** `CLAUDE_CODE_OAUTH_TOKEN`, the admin@teamnebula.ai
  account. Before the 2026-08-27 split this variable held the single Claude
  token, sourced from the `CLAUDE_CODE_OAUTH_TOKEN` secret in Secret Manager
  (project `nebos-dev`); confirm that secret now holds the admin token before
  rotating from it.
- **Backup (`claude-backup`):** `NEB_LLM_CLAUDE_TOKEN_BACKUP`, a second account.
  The repo does not record where this token is stored; add it here at the next
  rotation. Unset, the backup leg reports `absent` and a primary failure goes
  straight to `next` (or a 502).

Rotate a leg by updating its token at the source and re-copying it into
`shim.env`, then `systemctl --user restart neb-llm-shim`; check `/health` shows
both legs configured. A rotation that updates only one variable leaves the other
leg on the old token.

The retired Codex leg needed `hermes login`, an interactive device flow; nothing
calls it now.

## System prompts are per-backend, deliberately

`_compose()` folds system text into the user prompt and exists **only** for
Hermes, whose `-z` takes a single positional argument.

`call_claude` must NOT use it. Claude has a real `--system-prompt` channel, and
folding instructions into the user turn gets the request refused — a labelled
`[SYSTEM INSTRUCTIONS]` block inside user content is the exact shape of a prompt
injection, so the model correctly declines it. This was caught in a failover
drill: the fallback routed fine but returned a refusal instead of the answer.
Any future backend added here gets the same treatment — use its native system
channel if it has one.
