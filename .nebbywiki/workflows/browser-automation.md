---
type: concept
title: Browser automation — DOM agent, vision, and set-of-marks
description: The three autonomous browser-driving loops in packages/agent and how they plug into the acquire ladder as rungs 3-5
tags: [workflow, agent, dom, vision, computer-use, set-of-marks, guard]
timestamp: 2026-08-29
---

`packages/agent` implements three distinct "let an LLM drive a real browser" loops. They share a
goal (extract data or complete a task on a live page) but differ in how the model perceives and acts
on the page, and each backs one rung of the [acquire ladder](../architecture/acquire-ladder.md)
(tiers 3, 4, 5 respectively).

```mermaid
sequenceDiagram
  participant M as AgentModel (LLM)
  participant G as Guard
  participant D as PageDriver
  participant P as Live page
  M->>M: step() -> tool_use call(s)
  loop each tool call
    M->>G: check(tool, args)
    alt denied (allowlist / domain / budget / steps)
      G-->>M: tool_result error, no driver call
    else allowed
      G->>D: dispatch(navigate/click/type/scroll/...)
      D->>P: act on the page
      D-->>M: tool_result (or screenshot)
    end
  end
  M->>M: finish tool_use, one corrective retry against\noptional JSON Schema on mismatch
```

## Tier 3 — the DOM tool-calling agent (`loop.ts`, `driver.ts`, `guard.ts`, `tools.ts`)

`runAgent(config, deps)` (`packages/agent/src/loop.ts:226`) seeds the conversation with the goal and
start URL, does a non-fatal seed navigation, then loops `model.step()` → per-tool-call `guard.check()`
→ zod `validateToolInput` → dispatch through `runDriver`. `ALL_TOOL_TYPES`
(`packages/agent/src/tools.ts:34`) = `navigate, click, type, scroll, key, open_tab, switch_tab,
read_page, screenshot, solve_captcha, finish`.

`readPage()` computes a **ref-keyed element snapshot** in-page (role/name/selector/state folded
into a role string); the model targets elements by `ref` (preferred) or by `selector`/`role`+`text`/
`x,y` as fallbacks. `driver.ts::createDriver` (`driver.ts:114`) is backend-neutral over a
`DriverPage` abstraction — `createPlaywrightDriver`/`createPuppeteerDriver` (`driver.ts:486,496`)
adapt either engine to the same surface, and it tracks open tabs in order.

`Guard` (`guard.ts::check`, line 75; `createGuard`, line 123) is a **pure, no-IO** allow/deny
function, checked in this order: timeout → `maxSteps` → `maxUsd` (using `>=`, not `>`, so a run that
has exactly spent its budget is stopped before taking one more paid turn — `packages/agent/src/loop.ts`
around 286-302) → the `allowActions` tool allowlist → the domain allowlist for
`NAVIGATING_TOOLS = {navigate, open_tab}` (`guard.ts:18-24`). `open_tab` is gated on the domain
allowlist too — omitting that check would make it a trivial way to bypass the allowlist entirely.
Host matching is www-insensitive.

`finish` is handled specially: it gets **one** corrective retry if the model's data fails an
optional JSON Schema, and any tool calls batched alongside a `finish` in the same turn get answered
with a "skipped" stub so the API's tool_use/tool_result pairing invariant still holds
(`loop.ts:360-410`).

## Tier 5 — the vision (computer-use) loop (`vision-loop.ts`)

`runVisionLoop` (`packages/agent/src/vision-loop.ts:499`) is the Anthropic computer-use analog:
instead of the DOM agent's hybrid `read_page`/click-by-ref surface, it declares exactly **one**
Anthropic-hosted `computer` tool (`computer_20250124`, under the `computer-use-2025-01-24` beta) and
runs a screenshot → `tool_use` → dispatch → screenshot loop through a pure `VisionDriver`. The
viewport is pinned to the tool's `display_width_px`/`display_height_px` so the model's pixel
coordinates map 1:1 — it's a browser-scoped loop, never a desktop one.

`HYPERCRAWL_VISION_PROVIDER=claude-cli` swaps the transport to the local Claude Code CLI instead of
the raw Messages API (`vision-transport-claude-cli.ts`) — see
[Deploy and the LLM chain](../operations/deploy-and-llm.md) for why. Under that transport `maxUsd`
never trips (the CLI reports zero token usage), so `maxSteps` becomes the effective guard, and each
step costs a fresh CLI spawn (~10s) — fine as a last resort, wrong for anything chatty.

## Tier 4 — set-of-marks (`som-rung-real.ts`)

`runSomRungReal` (`packages/agent/src/som-rung-real.ts:255`) sits between the two: it overlays a
marked screenshot with a numbered legend and forces the model (regular vision + tool-use, default
`claude-opus-4-8`, not the pinned computer-use tool) to call `act` (click a mark number) or `finish`
via `tool_choice: "any"`.

**Invariant worth knowing**: SoM never throws. Any missing API key, page-open/navigation failure, or
mid-loop error resolves to `{kind: "fallthrough"}` (`som-rung-real.ts:245-254`) rather than an
exception, so the acquire ladder cleanly climbs to the pure-vision rung 5 instead of the whole
acquisition crashing on a rung meant to be a shortcut.

## The form-filling variant: `execute-application.ts`

A fourth surface, `executeApplication` (backing `hypercrawl_apply`), reuses the same
backend-neutral `PageDriver` but is a distinct orchestrator: a deterministic field-map drives most
of a form, with an optional long-tail agent for the fields it can't map, gated by a hard
**dry-run-by-default** invariant — `confirm` is threaded verbatim from the caller through
`buildApplyConfig` (`packages/mcp-server/src/index.ts:449-464`), and only `confirm === true` ever
lets the orchestrator core submit. Nothing in the MCP tool or REST route can flip that default.

## Backlog
- `packages/agent/src/field-map.ts` (the deterministic form-fill mapper `hypercrawl_apply` uses
  before falling back to an agent) hasn't been traced in detail yet.
