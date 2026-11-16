# HyperCrawl Multi-Fix Program

Design spec for four related HyperCrawl workstreams: REVIEW.md deferred hardening,
video-aware crawl enrichment, GitHub #230 fetch reliability, and ENG-1540 cookie-access
close-out verification.

## Goal

Ship sequential, reviewable PRs that:

1. Clear the safe REVIEW.md follow-ups without deploy risk.
2. Make crawl useful on YouTube and HTML5 `<video>` pages (transcript preferred, frames fallback).
3. Close the silent-empty / unattributed-failure gaps from issue #230, with a frozen corpus and nightly harness.
4. Confirm HyperCrawl’s ENG-1540 contracts remain correct and document the external Muse/Hermes gateway gate.

## Scope decisions

| Decision | Choice | Rejected alternative |
|---|---|---|
| Delivery | Sequential stacked PRs | Parallel mega-branch or one mega-PR |
| Video hosts (v1) | YouTube + generic HTML5 `<video>` | YouTube-only, or Vimeo/Loom/Mux-specific APIs |
| Video trigger | Auto-upgrade whenever a clear player is present | Empty-markdown-only, or opt-in flag |
| Video API surface | Extend `hypercrawl_crawl` / `POST /v1/crawl` | Dedicated `hypercrawl_video_read` tool |
| Frame delivery | Bounded `frames[]` base64 PNG + MCP image blocks | Text-only summaries, or artifact URL store |
| Full video download | Out of scope | Return mp4/HLS bytes |
| Empty crawl contract | Shared classifier for REST + MCP; empty ≠ success | Leave MCP crawl returning raw empty markdown |
| Extractable-text bar | Non-empty usable body **or** successful video enrichment for v1 | Immediately require ≥200 chars after boilerplate strip |
| Live corpus | Nightly on `hypercrawl-vm`, not PR CI | Block every PR on live mid-market sites |
| ENG-1540 | Verify HyperCrawl + docs; external gateway release is out-of-repo | Pretend HyperCrawl alone closes Linear |

## Program structure (PR order)

| Order | PR | Scope | Base |
|---|---|---|---|
| 1 | REVIEW-A | Shared bridge cookie pull wiring, usage-string fix, per-row session decrypt guard, `session__` naming | `main` |
| 2 | Video crawl v1 | Detect YouTube/HTML5; transcript then frames; enrich crawl + MCP image blocks | after #1 |
| 3 | #230 core | Shared empty classifier (if not fully landed in #2), attribution, corpus freeze, offline tests, nightly harness stub, targeted fetch fixes from diagnosis | after #2 |
| 4 | REVIEW-B/C | Domain normalize + `secretIdFor` hardening; shared `StorageState` type | after #3 |
| 5 | ENG-1540 close-out | Regression confirm + docs; checklist for backdoor gateway / Muse / Hermes acceptance | anytime after #1 |
| 6 | REVIEW-D | `vm-startup` run compiled JS | last |

Hard rules across PRs:

- No silent empty crawl success.
- Video never downloads full media files.
- Frames capped (count and bytes).
- No PR-CI dependence on live corpus hosts.

---

## Track 1 — REVIEW-A (safe cleanup)

### In scope

1. Route `cookiesSyncCmd` through the existing `pullCookiesViaBridge` helper in `packages/cli/src/session.ts` (remove the duplicated poll/retry loop in `commands.ts`).
2. Fix the catch-all CLI usage string so `auth list` takes no domain (help text in `args.ts` is already correct).
3. Guard session listing so one corrupt/undecryptable row cannot fail the entire list (per-row try/catch in the DB `getSessions` / `authList` path).
4. Align human-facing error and log strings with the real Secret Manager id form `session__<domain>`.

### Out of scope

Domain identity migration, `secretIdFor` injectivity, StorageState consolidation, `vm-startup` compiled ExecStart.

### Acceptance

- Unit/CLI tests cover: shared helper used by sync; corrupt row skipped/reported without blanking siblings; usage string; naming.
- `npx tsc -b` clean; focused vitest suites green.

---

## Track 2 — Video crawl v1

### Trigger

After HTML/markdown is available in crawl, detect a clear player:

- **YouTube:** canonical watch/embed/shorts URL, or iframe/`ytplayer` embed to youtube.com / youtu.be.
- **HTML5:** one or more `<video>` nodes with resolvable `currentSrc` / `<source>` (blob: usable only in-browser for frames).

If none → existing crawl path unchanged.

### Enrichment order

1. **Transcript first**
   - YouTube: caption/timedtext tracks when exposed (prefer human, else ASR); plain text (+ optional cue timestamps in metadata).
   - HTML5: WebVTT / `<track kind="captions|subtitles">` when present and fetchable (same-origin or already in DOM).
2. **Frames if transcript missing or empty**
   - Existing browser session: seek/play briefly; capture up to **N=6** screenshots at spaced timestamps.
   - Prefer element screenshot of `<video>` when possible; else viewport.
3. **Never** download or return the full media file or HLS segments.

### Response shape (additive)

```ts
{
  url,
  markdown,
  video?: {
    kind: "youtube" | "html5",
    videoUrl?: string,
    transcript?: string,
    transcriptSource?: "youtube_captions" | "vtt" | "none",
    frames?: Array<{ tMs?: number; mime: "image/png"; base64: string }>,
    frameCount: number,
    reason?: string
  }
  // existing blocked/code/timings preserved
}
```

MCP `hypercrawl_crawl`: when `frames` are present, also emit image content blocks (same pattern as `hypercrawl_browser_screenshot`).

### Markdown behavior

Keep page markdown. If a transcript exists, append a delimited `## Video transcript` section. If only frames, keep page text and note that frames were attached (text-only clients must not be told the content is “in the markdown”).

### Budgets / safety

- Video enrichment wall ~15s; total crawl still respects existing crawl timeout.
- Max ~6 frames; omit individual frames over ~1.5MB; soft total ~6MB.
- Authenticated pages reuse crawl’s existing session cookies; no cookie export.
- Player detected but transcript and frames both fail → machine-readable crawl error (not empty success).

### Tests

- Unit: YouTube URL/embed detection; HTML5 source resolution; player-present vs article-only.
- Unit: transcript-preferred path skips frames; empty transcript triggers frames.
- Fake-browser integration: frame cap; MCP image blocks.
- Fixture HTML only in default CI; optional live opt-in later.

### Non-goals (v1)

Vimeo/Loom/Mux-specific APIs, audio-only podcasts, OCR of frames, durable frame storage, `acquire` ladder changes.

---

## Track 3 — #230 fetch reliability

### Shared empty contract (with video)

One crawl outcome classifier for REST and MCP:

| Outcome | When | Result |
|---|---|---|
| Success | Usable body text **or** successful video enrichment (transcript and/or ≥1 frame) | 200 + payload |
| Empty failure | No usable markdown **and** no video enrichment | Error (`EMPTY`, or refined `JS_SHELL` / `BLOCKED` / `GENUINELY_EMPTY` when classifiable) |
| Timeout / transport | Existing paths | Keep codes; ensure attribution fields |

MCP `hypercrawl_crawl` must use the same classifier as REST `/v1/crawl`.

### Instrumentation (additive)

Failures and empty outcomes include `code`, `retryable`, `error`, `timings` where known. Acquire responses expose `via` / `reason`; REST may add optional `attempts[]` summary without breaking callers.

### Corpus

- Freeze `packages/core/src/__tests__/corpus.json` **before** fetch-layer behavior changes in this PR (include pioneerservice, lincolnelectric, prospeo baselines; choose remaining domains before fixes).
- Default CI: offline/unit only.
- Nightly live corpus on `hypercrawl-vm`: script/workflow documented, not PR-blocking. Floors match issue #230 once a measured baseline exists (≥16/20 crawl, zero silent empties, latency caps).

### Diagnosis

PR body or short doc records layer+cause for the three baselines after probes against current `main`. Fixes target named layers only.

### In / out of scope

**In:** classifier unification, attribution gaps, empty≠success, corpus freeze, offline tests, nightly harness stub, targeted proven fetch fixes.  
**Out:** full ladder redesign; proxy account operations; Instagram/auth platforms; mandatory ≥200-char boilerplate-stripped bar until stripping is reliable (follow-up if corpus demands it).

---

## Track 4 — ENG-1540 close-out

### Already on HyperCrawl `main` (PR #501)

- `cookie_sync` falls back to tenant saved sessions on `bridge_unavailable` / missing Collector cookies.
- Metadata-only session listing (`hypercrawl_auth_list`, `GET /v1/sessions`) — no cookie values.
- Cookie-backed URL crawl via host session.
- LinkedIn remains on `hypercrawl_linkedin_read` / server profile, not cookie store.

### This track’s HyperCrawl work

- Keep regression tests green.
- Document Muse/Hermes paths for session list + cookie-backed crawl.
- Publish an acceptance checklist for the **external** gate: `Screddyice/backdoor` products_mcp read-policy release + live Muse/Hermes verification.

### Cannot close Linear from this repo alone

ENG-1540 stays open until the gateway release and caller acceptance complete. HyperCrawl PRs must not claim ticket closure without that evidence.

---

## Track 5 — REVIEW-B/C and REVIEW-D

### REVIEW-B/C

- Shared domain normalize (`www.` strip) for save/push/lookup with dual-read of old keys/rows.
- Harden `secretIdFor` (validate hostname; avoid `sub.example.com` vs `sub_example_com` collisions).
- Single `StorageState` (+ cookie type) in `@hypercrawl/shared` or registry re-export; remove duplicate defs and structural casts.

### REVIEW-D (last, isolated)

- `vm-startup.sh`: `tsc -b` (or package build) + ExecStart on compiled JS; keep `npm ci` + release commit pin.
- Requires staging smoke before production VM/Cloud Run.

---

## Cross-cutting testing strategy

| Layer | What |
|---|---|
| Unit | REVIEW helpers; video detection; empty classifier; attribution mapping |
| Integration (fake browser) | Video frames + MCP image blocks; crawl empty≠success for MCP and REST |
| Offline fixtures | HTML shells, YouTube embed pages, caption VTT |
| Nightly (host) | Live corpus against `corpus.json` — not PR CI |
| Manual / release | ENG-1540 Muse/Hermes after gateway deploy; REVIEW-D staging smoke |

## Rollback

Each PR is independently revertable. Video and #230 are additive contracts first; tighten empty classification behind tests. REVIEW-D rollback = restore prior ExecStart.

## Open risks

- Raising empty strictness can false-fail short legitimate pages — mitigate by coupling success to video enrichment and deferring ≥200-char strip.
- YouTube caption endpoints change — isolate behind a small adapter; frames remain the fallback.
- Live corpus flakiness — never gate PR CI.
- ENG-1540 external dependency — track explicitly; do not block HyperCrawl PRs on Muse release timing.
`}