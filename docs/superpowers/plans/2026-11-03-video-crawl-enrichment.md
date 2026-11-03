# Video Crawl Enrichment Implementation Plan

> **For agentic workers:** Track 2 of `docs/superpowers/specs/2026-11-03-hypercrawl-multi-fix-design.md`.

**Goal:** When crawl hits a YouTube or HTML5 `<video>` page, return a transcript if available, otherwise up to 6 PNG frames (MCP image blocks + REST `video` field).

**Architecture:** Detection/captions/frames live in `@hypercrawl/core`. MCP/REST call `crawlWithVideoEnrichment` after `fetchHtml`. Transcript preferred; frames via short-lived `withDrivablePage`.

**Status:** Implemented on branch `cursor/video-crawl-enrichment-8762`.

## Files

- `packages/core/src/video-detect.ts` (+ test)
- `packages/core/src/youtube-captions.ts` (+ test)
- `packages/core/src/html5-captions.ts`
- `packages/core/src/video-frames.ts`
- `packages/core/src/video-enrich.ts` (+ test)
- `packages/mcp-server/src/crawl-video.ts` (+ test)
- Wire: `packages/mcp-server/src/index.ts`, `rest-wiring.ts`
`}