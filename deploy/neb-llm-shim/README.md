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

## Logins (interactive, human-only)

- **Codex (primary):** `hermes login` on the box, as the account you want billed.
- **Claude (fallback):** `claude` then `/login`. Until this is done `/health`
  reports `fallback: claude` but the leg fails on use — it is installed, not
  authenticated.
