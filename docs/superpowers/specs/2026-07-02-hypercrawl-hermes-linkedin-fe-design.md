# HyperCrawl: Hermes LLM backend, LinkedIn coverage, front-end comprehension

Date: 2026-07-02
Status: DRAFT — proposed direction, pending Shawn's review. Options below reflect the
brainstorming defaults chosen while Shawn was away; each is called out so they can be
overridden before we cut plans.

## Context

Three requests, all against the live HyperCrawl engine (`teamnebula-ai/hypercrawl`):

1. It can't get past LinkedIn's auth blocks.
2. It's weaker than we want at understanding a website's front-end.
3. We want TMN's Hermes instance to power the LLM part.

HyperCrawl today has three distinct LLM consumers, and they matter for all of the above:

- `toolgen` (`packages/toolgen`) — single-shot: reduced DOM in, a reusable scraping
  Template (selectors/extractors) out. Seam: `LlmClient.complete(prompt) => string`.
- The DOM agent (`packages/agent`, `runAgent` / `createAnthropicAgentModel`) — a
  multi-turn tool-use loop (`read_page` / `click` / `type` / `navigate` / `finish`).
  Seam: `AgentModel.step(messages, tools) => AssistantTurn`.
- The vision driver (`runVisionLoop`) — Anthropic computer-use: screenshots in,
  click-at-x/y / type / scroll out. Needs a vision model with the computer-use beta.

All three currently instantiate the Anthropic SDK directly (`model.ts:184`,
`toolgen/src/anthropic.ts`, `vision-loop.ts`), defaulting to `claude-sonnet-4-6`.

## The load-bearing constraint: what Hermes actually exposes

Probed on `neb-brain-hostinger` (2026-07-02). Hermes exposes exactly one LLM surface:

- `hermes-llm-proxy.service` → uvicorn on `127.0.0.1:8220`.
- One route: `POST /llm/generate` with `{system, prompt, model}` → `{text}` (plus
  `GET /llm/health`, bearer-auth via `_check_auth`).
- Implementation shells out to the `hermes` CLI: `hermes -m <model> -z "<system>\n\n<prompt>"`.
  Backend is codex/gpt-5.4 over OAuth, with an ollama fallback.

Consequences:

- No native tool-calling. No vision / image blocks. No multi-turn Messages API.
  It is a single-shot text generator.
- It binds loopback only, on a box HyperCrawl does not run on. HyperCrawl runs on the
  GCE VM `hypercrawl-vm`, which already sits on a Tailscale interface (per
  `deploy/README.md`). Reaching Hermes therefore needs the proxy bound to the
  Hostinger tailnet IP (the gateway already does this on `100.98.215.63:8443`),
  guarded by the bearer token it already checks.

So "use Hermes for the LLM part" is clean for `toolgen`, viable-with-work for a
text-only DOM agent, and not possible for the vision driver without new proxy and
backend capability we have not verified.

## Goals

- Route the LLM work that Hermes can do to Hermes, cleanly and reversibly, cutting
  Anthropic spend without losing capability.
- Make LinkedIn coverage reliable beyond person-profile URLs.
- Make the agent's and toolgen's understanding of a page materially better.

## Non-goals

- Rebuilding a LinkedIn anti-detection arms race inside HyperCrawl.
- Forcing the vision driver onto Hermes (blocked by capability; keep it on Anthropic).
- Any rework of the registry, MCP transport, or deploy topology beyond exposing the
  Hermes proxy on the tailnet.

## Chosen direction (defaults, pending confirmation)

- Workstream A — LLM: a pluggable provider abstraction. Route `toolgen` and a new
  text-only DOM-agent path to Hermes; keep the vision driver (and, by config, the
  DOM agent when we want top quality) on Anthropic. Provider selected by env/config.
- Workstream B — LinkedIn: extend the Apify specialist beyond profiles (company,
  posts, search, feed) as the reliable default, and wire the residential-proxy +
  authed-cookie browser as a best-effort fallback for what Apify can't cover.
- Workstream C — front-end: replace both hand-rolled perception surfaces (the agent's
  `snapshotElements` and toolgen's `reduce-dom`) with Playwright's native accessibility
  snapshot plus a structural outline, shared by both paths.

The three are independent and separately shippable. Recommended order: A, then C, then
B — A unlocks the cost win and is the cleanest seam; C compounds by making every model
call (Hermes or Anthropic) see a better page; B is valuable but the most externally
dependent (Apify actors, LinkedIn's moving target).

---

## Workstream A — pluggable LLM provider, Hermes backend

### Design

Introduce one provider seam that both existing seams already imply:

- `toolgen` already depends on `LlmClient.complete(prompt) => string`. Add
  `createHermesClient({ baseUrl, token, model })` that POSTs to `/llm/generate`.
  This is a ~30-line adapter and needs no prompt changes — `buildPrompt` already asks
  for JSON, and `generateTemplate` already parses free text.
- The DOM agent depends on `AgentModel.step(messages, tools) => AssistantTurn`. Add
  `createHermesAgentModel(...)` that implements `step` as a ReAct-over-text shim:
  serialize the transcript + tool specs into a single prompt that instructs the model
  to emit one JSON action (`{tool, input}` or `{finish, answer}`), call `/llm/generate`,
  and parse the reply back into an `AssistantTurn` with a synthetic `ToolCall`. The
  agent loop, tools, guard, and driver are unchanged — only the model implementation
  swaps. No vision: the Hermes agent path runs DOM-only (no screenshots), which is
  fine because the DOM driver already prefers acting by `ref`/selector over x/y.
- Selection: a small `resolveModel(purpose, env)` factory in the MCP server wiring
  (`deps.ts` / `index.ts`) picks Hermes or Anthropic per purpose (`toolgen`,
  `dom-agent`, `vision`). Env: `HYPERCRAWL_LLM_PROVIDER` (`anthropic` | `hermes` |
  `auto`), `HERMES_LLM_URL`, `HERMES_LLM_TOKEN`, `HERMES_LLM_MODEL`. Default stays
  `anthropic` so nothing regresses until the env is set. `auto` = Hermes for
  toolgen + dom-agent, Anthropic for vision.

### Units and boundaries

- `packages/toolgen/src/hermes.ts` — `createHermesClient` (mirrors `anthropic.ts`).
- `packages/agent/src/model-hermes.ts` — `createHermesAgentModel` + the transcript↔text
  serializer/parser, unit-tested with an injected transport exactly like `model.ts`.
- `packages/agent/src/model-provider.ts` (or extend `deps.ts`) — `resolveAgentModel` /
  `resolveToolgenClient` reading env.
- `packages/shared/src/config.ts` — extend `HyperCrawlConfig` with the Hermes fields
  and a `llmProvider`.

### Infra prerequisite

Expose `hermes-llm-proxy` on the Hostinger tailnet interface (bind the tailnet IP
alongside loopback, or front it with the existing gateway), keep its bearer check,
and set `HERMES_LLM_URL`/`HERMES_LLM_TOKEN` on `hypercrawl-vm`. One-time server change,
tracked as a sub-task.

### Risks

- gpt-5.4's reliability at emitting well-formed single-action JSON drives the DOM-agent
  path's success rate. Mitigation: strict JSON schema in the prompt, a repair retry on
  parse failure (the loop already tolerates a corrective retry), and keep Anthropic as
  the configured default for the agent until we measure Hermes on a fixture suite.
- Hermes latency (a CLI subprocess per call) is higher than the SDK. Acceptable for
  toolgen (one call); watch it for the multi-turn agent.

---

## Workstream C — front-end comprehension

### Design

Both perception surfaces are hand-rolled and lossy:

- Agent: `driver.ts:snapshotElements` queries a fixed interactive selector, approximates
  role/name in-page, and emits a flat list of interactive elements plus page markdown.
  It sees buttons/links/inputs but not landmarks, headings hierarchy, or disabled/
  hidden state, and its name computation is a heuristic.
- Toolgen: `reduce-dom.ts` dumps a 12k-char flat text of tags+attrs, truncating content
  over budget.

Replace both with Playwright's native accessibility snapshot (Playwright 1.60 is
installed; `locator.ariaSnapshot()` / the internal AI snapshot produce a ref-annotated
accessibility tree — the same shape Playwright MCP feeds models, and it already uses
`eN`-style refs which the agent loop expects). Add a `snapshotAccessibility()` method to
the `DriverPage` seam with a per-backend implementation (Playwright native; Puppeteer via
`page.accessibility.snapshot()`), so the shared snapshot drives both the agent's
`read_page` and toolgen's input. Keep markdown as a complementary content channel.

### Units and boundaries

- Extend the `DriverPage` interface (`packages/agent/src/types.ts`) with
  `snapshotAccessibility()`; implement in `driver-playwright.ts` and `driver-puppeteer.ts`.
- `driver.ts:readPage` composes the a11y tree + markdown into the agent's snapshot.
- `toolgen` takes the a11y tree (or a structural outline built from it) instead of the
  raw `reduce-dom` output; `reduce-dom` stays as a fallback for the non-browser
  (fetched-HTML) path.

### Risks

- The a11y tree can be large; keep a budget and a deterministic truncation that drops
  by depth/landmark, not by cutting the tail (the current `reduce-dom` bug class).
- Backend parity: Puppeteer's a11y snapshot is shaped differently from Playwright's;
  normalize both to one internal shape behind the driver seam.

---

## Workstream B — LinkedIn coverage

### Design

Current state: `specialists.ts` delegates LinkedIn to Apify's
`harvestapi~linkedin-profile-scraper`, but only for `/in/<slug>` URLs. Everything else
falls through to the browser cascade and hits the authwall (`authwall` is already a
block marker in `escalate.ts`).

- Primary — extend the specialist registry with per-path Apify actors: company pages,
  posts/activity, and search/people. Each actor renders to the same minimal semantic
  HTML the profile actor already produces, so the rest of the pipeline is unchanged.
  Route by URL shape inside the LinkedIn specialist (`/in/`, `/company/`, `/posts/`,
  `/search/`). Inert without `HYPERCRAWL_APIFY_TOKEN`, exactly as today.
- Fallback — for LinkedIn URLs no actor covers, run the authed browser with the
  residential proxy already provisioned for TMN (Webshare, in the Hermes env) wired to
  `HYPERCRAWL_RESIDENTIAL_PROXY`, plus real session cookies via the extension/bridge
  `cookie_sync`. Best-effort: LinkedIn walls headless sessions aggressively, so this is
  a safety net, not the primary path.

### Risks

- Apify actor coverage and cost per URL type; confirm which `harvestapi` (or alternative)
  actors exist for company/posts/search before committing selectors.
- The authed-browse fallback is fragile by nature; treat any success as a bonus and
  never let its flakiness mask the reliable Apify path.

---

## Sequencing

1. Workstream A (LLM provider + Hermes) — cleanest seam, immediate cost lever. Ship
   toolgen-on-Hermes first (lowest risk), then the DOM-agent path behind config.
2. Workstream C (front-end comprehension) — compounds A by improving every model call.
3. Workstream B (LinkedIn) — most externally dependent; do after the engine is stronger.

Each workstream is its own spec → plan → implementation cycle. This document is the
umbrella; the first plan we cut is Workstream A.

## Open questions for Shawn

- Confirm the three defaults above (Hermes scope, LinkedIn approach, FE surface), or
  redirect any of them.
- Is cutting Anthropic spend the main driver for Hermes, or privacy/self-hosting? It
  changes how hard we push the DOM-agent-on-Hermes path vs. keeping Anthropic default.
- OK to make the one-time server change to expose `hermes-llm-proxy` on the TMN tailnet?
- Do we already know which Apify actors cover LinkedIn company/posts/search, or is that
  a discovery sub-task inside Workstream B?
