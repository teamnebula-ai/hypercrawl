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
                                                          |-- primary : hermes -z  (openai-codex)
                                                          `-- fallback: claude -p
```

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
- `curl -s localhost:8646/health` → `{status, primary, fallback}`
- Responses carry `via` (`hermes-codex` | `claude-fallback`) so a silent failover
  is visible; the previous outage went unnoticed for five days precisely because
  nothing surfaced which backend was serving.

## Credentials

- **Codex (primary):** already logged in on the box (`hermes status` →
  `OpenAI Codex ✓`). To move it to a dedicated TMN account: `hermes logout` then
  `hermes login`, which is an interactive device flow.
- **Claude (fallback):** authenticated **headlessly** via
  `CLAUDE_CODE_OAUTH_TOKEN` in `shim.env`, sourced from the long-existing
  `CLAUDE_CODE_OAUTH_TOKEN` secret in Secret Manager (project `nebos-dev`). No
  interactive login was required. Rotate by updating that secret and re-copying
  it into `shim.env`.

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
