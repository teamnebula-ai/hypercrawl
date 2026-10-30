# neb-llm-shim

Serves the authenticated `/llm/generate` HTTP contract for HyperCrawl and email
agents. Runs on `neb-ops-gcp` (project `teamnebula-ai`, zone `us-east5-a`) as the
systemd **user** unit `neb-llm-shim.service`.

## Backends and wiring

`NEB_LLM_BACKEND=codex` invokes native Codex on the VM and has no fallback.
The default `claude` mode preserves the existing Claude primary, backup, and
optional next-shim ladder for installations that have not migrated.

```
HyperCrawl / email agents --> authenticated HTTP --> neb-llm-shim
                                                    | cursor mode: agent -p --mode ask
                                                    | codex mode: native codex exec
                                                    | claude mode: primary -> backup -> optional next
```

`model-hermes.ts` is the legacy HTTP adapter name. Its request contract is
`{system, prompt, model?, maxTokens, imageB64?}` and its response includes `text`.
The adapter name does not determine which agent executes. The unused historical
`call_hermes` helper is not part of either active backend.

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

## Operating the default Claude backend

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

## Default Claude credentials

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

## Native Codex mode

Set `NEB_LLM_BACKEND=codex`, `NEB_LLM_CODEX_BIN` to the installed Codex
executable's absolute path, and `NEB_LLM_CODEX_HOME` to an existing authenticated
Codex profile. `NEB_LLM_CODEX_MODEL` optionally pins a model supported by that CLI.
Deploy both `neb_llm_shim.py` and `codex_backend.py` together. Restart the existing
user service only after the tests and an isolated generation probe pass.

This mode keeps the authenticated `/llm/generate` contract and returns `via=codex`.
It invokes native `codex exec` on the serving VM and uses OpenAI-hosted inference.
It never calls Hermes, Claude, or the next shim, including on failure. The existing
profile supplies authentication; callers cannot override its model or credentials.
Startup requires a bearer token and rejects ambient machine-managed Codex config.
The child receives only its Codex profile and basic runtime environment, disables
MCP, hooks, plugins, host tools and web search, and runs in an ephemeral read-only
working directory. System instructions use Codex's developer-instruction setting;
user content travels on stdin. Images are attached with Codex's image argument.
A timed-out invocation and its descendants are terminated; partial output is rejected.

For HyperCrawl installations using the existing HTTP adapter, select the strict
`HYPERCRAWL_LLM_PROVIDER=hermes` transport, not `auto`, and point its URL to this
Codex endpoint. Also set `HYPERCRAWL_VISION_PROVIDER=hermes` and `HERMES_LLM_API=native`
when vision is enabled. The explicit API shape makes the direct vision tool use
this endpoint’s native image transport instead of the older OpenAI-shaped loop.
Here `hermes` names the legacy JSON transport; no Hermes agent executes. `auto`
would permit the client's local Claude fallback and is not Codex-only.
Email agents can set `TMN_EMAIL_AGENT_LLM_URL` to the endpoint's `/llm` base
(they append `/generate`) with the existing bearer secret. Preserve mailbox pause,
dry-run, identity and delivery gates. Do not reactivate retired worker copies.

Verify authenticated generation, native Codex process execution, and each real
consumer's result. Health alone proves neither inference nor delivery.

## Cursor ask mode

Set `NEB_LLM_BACKEND=cursor`. Set `NEB_LLM_CURSOR_BIN` to the absolute path of
the Cursor `agent` binary. Set `NEB_LLM_CURSOR_AUTH_FILE` to the CLI login
file, `~/.config/cursor/auth.json`. Each request symlinks that file into a
temporary home and leaves the original in place. The child environment has
`PATH`, `HOME`, `TMPDIR`, and `LANG`. It has no `CURSOR_API_KEY`.

`NEB_LLM_CURSOR_MODEL` pins a model when it is set. The request `model` field
does not select one. Restart the user service after a generate call returns
`via` of `cursor`.

The handler passes the instructions and user prompt as a JSON envelope on
stdin, which is closed after the complete input is written. Cursor does not
need to read prompt files with a tool. It uses the standard CLI prompt path,
not the internal-only system-prompt override:

```
agent -p --output-format text --trust --sandbox disabled --workspace <dir> --mode ask --allowed-tools read_tool_call
```

Ask mode is read-only. `--sandbox disabled` is required on neb-ops-gcp because
AppArmor refuses the sandbox helper there. The flag is per process and does
not change the user CLI config. The per-call allowlist permits file reads for
the optional screenshot; shell commands, MCP and other agent tools are excluded.

Neither prompt is placed on argv, because Linux caps one argv element at
128 KiB. A screenshot is copied in as `image.png`. The shim bearer stays out
of the child environment. The process group is killed after every request,
including successful requests, so Cursor's worker and language-server children
cannot accumulate. A non-zero exit or an empty answer becomes
HTTP 502 with `via` omitted. Claude, Codex, and the next shim are not called.

Cursor downloads account plugins and npm packages on a cold start. Repeating
that work for every request can exceed the caller's preview deadline. Only
the `.cursor/plugins`, `.cursor/skills-cursor`, `.npm` and `.cache` directories
are reused; the request's
home, authentication symlink, images and chat state are temporary. Instructions
and prompt text are passed in memory, not written to prompt files.
The private cache directory is `generation-cache` beside the CLI login file. Cache slots are
locked across processes and follow `NEB_LLM_MAX_INFLIGHT` (default 2), so
concurrent requests do not write to the same plugin cache. Include cache-slot
waiting in the request timeout. Warm each slot with a synthetic generation
before routing production traffic after the first install or a cache reset.

Callers on this machine keep sending the shim bearer. A Cloud Run caller that
has no copy of that bearer sends a Google identity token instead. Set
`NEB_LLM_GOOGLE_AUDIENCE` to the token audience and `NEB_LLM_GOOGLE_CALLER_SA`
to that caller service account.

In Cursor mode, authenticated direct remote jobs and Google-authenticated jobs
are capped at one fewer than `NEB_LLM_MAX_INFLIGHT`, reserving a worker for
static-bearer requests through the loopback proxy, such as response previews.
Cloud Run jobs may use the same bearer, so authentication alone cannot identify
them. The socket peer selects the direct remote path; forwarded headers are not
trusted for this decision. Both classes still share the global limit. With a
limit of 1, requests remain serial and no separate worker can be reserved.
On a shared VM previously running two background workers, a limit of 3 retains
those two workers and adds one interactive worker. Check memory/CPU headroom and
warm the additional cache slot before enabling traffic.

HyperCrawl keeps `HYPERCRAWL_LLM_PROVIDER=hermes` and points `HERMES_LLM_URL`
at this shim. The name `hermes` is the JSON shape. Cursor performs the
generation. Bulk classification of tens of thousands of rows still needs a
batch API. One agent process per request is the DOM-agent tier.

```bash
python3 -m unittest discover -s deploy/neb-llm-shim -p 'test_*.py'
```
