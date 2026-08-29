---
type: concept
title: The acquire() capability ladder
description: How hypercrawl_acquire climbs from a cheap fetch to a paid specialist without silently returning boilerplate
tags: [architecture, acquire, waterfall, escalation, capability-memory]
timestamp: 2026-08-29
---

`hypercrawl_acquire` (and the per-page loop inside `hypercrawl_crawl_site`) don't just fetch a page —
they run a **ladder** of increasingly expensive rungs until one actually satisfies the caller's
intent, tracked with a two-axis budget (`maxUsd`, `maxSlotSeconds`). This is the mechanism the
README calls "finding F5": a cheap rung (the data waterfall) *always* returns something, even an
empty markdown floor, so climbing has to be driven by an explicit success predicate rather than "did
it throw."

## The ladder engine: `packages/core/src/acquire.ts`

`acquire(url, intent, deps: LadderDeps)` (`acquire.ts:261`) iterates `deps.ladder` (ordered
`LadderRung`s, `acquire.ts:107-129`) in order. Before each rung:

1. Check `exceededBudget` (`acquire.ts:231`) against `maxUsd`/`maxSlotSeconds` independently; if
   exhausted, return a `loudBlocked` outcome rather than silently stopping.
2. Compute `remaining` budget (total minus prior spend, `acquire.ts:287`) and pass it to the rung,
   so a self-capping rung (the DOM agent, vision) bounds its own run instead of ignoring the ladder's
   budget.
3. Call `rung.run(url, intent, remaining)`. `null` means "inapplicable, keep climbing"; a thrown
   error is recorded as a failed attempt and climbing continues; a `RungResult` is checked by
   `succeeded(intent, r)` (`acquire.ts:196`) — for a `data`/`extract` intent, a `via: "markdown"`
   result, a `blocked: true` result, or empty data all count as **failure**, even though the
   waterfall rung always returns *something*.

The first rung whose result passes `succeeded()` wins immediately. If every rung is exhausted, the
outcome is `loudBlocked` with the last failure's reason — never a quiet 200 with boilerplate.

## Assembling the actual 0-6 ladder: `packages/mcp-server/src/acquire-tool.ts`

`runDataAcquire` (`acquire-tool.ts:92`) builds the concrete rungs and picks a start tier:

```mermaid
flowchart TD
  start(["runDataAcquire(url, needle)"]) --> cold{"coldStartRung /\ncapability memory"}
  cold -->|"no memory wired"| r0
  cold -->|"memory: cheapest rung\nabove success threshold"| skip["skip to that tier"]
  r0["Tier 0-1: acquireData()\nAPI replay -> hydration -> markdown floor"] --> r2
  r2["Tier 2: runExtract\nlearned selector tool (optional)"] --> r3
  r3["Tier 3: runAgent\nDOM tool-calling agent (optional)"] --> r4
  r4["Tier 4: runSom\nset-of-marks click-a-mark (optional)"] --> r5
  r5["Tier 5: runVision\ncomputer-use loop (optional)"] --> r6
  r6["Tier 6: specialist\nplatform provider, always present"]
  r6 --> done(["AcquireOutcome\n{data|markdown, tier, costUsd, slotSeconds, blocked, via, attempts}"])
  skip -.-> done
```

- **Tier 0-1 — the data waterfall** (`packages/core/src/waterfall.ts:54`, `acquireData`): Layer 1
  browserless API replay (`deps.findApiTemplate` + `replayApi`, `waterfall.ts:59-71`) → Layer 2
  hydration, one `fetchHtml` render + `extractEmbeddedData`, a "hit" requires embedded data *and* a
  needle match (`waterfall.ts:82-97`) → Layer 3 markdown floor, which always returns even `""` on a
  fetch failure (`waterfall.ts:75-80,99-101`). Layers 2/3 opportunistically learn an API template
  (`maybeLearn`) so future calls short-circuit to Layer 1.
- **Tier 2 — learned extract** runs a previously-generated selector `Template` (see
  [toolgen](../operations/deploy-and-llm.md)) if the registry has one for the domain; skipped
  otherwise.
- **Tier 3 — DOM agent**, **Tier 4 — set-of-marks**, **Tier 5 — vision**: three different ways of
  letting an LLM drive a real browser. See [Browser automation](../workflows/browser-automation.md)
  for how each loop works; here they're just increasingly expensive ladder rungs.
- **Tier 6 — specialist**: a platform provider (`resolveProviderByUrl`). `shortCircuits` on a
  provider (e.g. LinkedIn, Instagram, X, TikTok, Facebook — all authwalled) cold-starts the ladder
  straight to tier 6 (`acquire-tool.ts` via `hasSpecialist`, `mcp-server/src/index.ts:623-627`);
  publicly-fetchable providers (Reddit, beehiiv, Luma) do **not** short-circuit, so a 404 or rate
  limit falls back to the cheaper waterfall instead of hard-failing. See
  [Site crawling and platform providers](../workflows/site-crawl-and-platforms.md).

**Capability memory** (`packages/registry/src/capability.ts`, table `capability_memory`) tracks
per-(tenant, domain, page-type, rung) success rate with decay, so a repeatedly-successful domain
starts on its cheapest working rung instead of always re-climbing from 0. A non-memory deployment
falls back to the pure `coldStartRung` heuristic: specialist present → 6, learned tool present → 2,
else 0. After a run, every non-skipped attempt is recorded — **except** a transient flake on the
agent/vision rung (`isTransientAgentStop`), which is deliberately never recorded so one network
hiccup can't demote a normally-working rung.

## The block-escalation waterfall (a different ladder, one level down)

Every `fetchHtml`/`fetchPage` call under the hood may itself escalate through
`fetchWithEscalation` (`packages/core/src/escalate.ts:129`) when the *raw fetch* looks blocked —
this is orthogonal to the acquire ladder above (it's about getting *a* page through, not about
whether the page's data satisfies intent):

```
Tier 3 specialist short-circuit (if configured for this domain, skips the browser entirely)
  -> Tier 1 direct fetch, checked by looksBlocked() (403/429/503, known challenge markers,
     or a tiny/contentless body)
  -> Tier 1.2 captcha solve on the SAME ip (only if detectCaptcha() finds a solvable widget —
     rotating the exit doesn't clear a captcha)
  -> Tier 1.5 residential proxy retry (HYPERCRAWL_RESIDENTIAL_PROXY)
  -> Tier 2 managed unblocker (scrapingbee | brightdata | oxylabs | generic)
```

Each tier is optional via injected deps; omitting one simply disables it. The final result carries
`blocked: true` if every tier stayed blocked, so callers up the stack (like the `data`-intent
`succeeded()` check above) can tell a real block from an honest empty page.

## Backlog
- `packages/core/src/heal.ts` (selector self-repair, feeding `registry/promote.ts`) isn't covered
  yet — worth a short section once the healing flow has more surrounding docs to link.
