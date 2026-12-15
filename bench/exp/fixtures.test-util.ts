/** Synthetic page fixtures for the labeller tests (no third-party HTML). */
import type { RawSnapshot } from "../live/corpus.js";

export const S1 = "The harbour authority approved the new ferry timetable on Tuesday after a long consultation.";
export const S2 = "Commuters on the northern route will see departures every twelve minutes during peak hours.";
export const S3 = "Funding for the two additional vessels comes from a regional transport grant announced last spring.";
export const S4 = "Local businesses expect footfall along the waterfront to rise by roughly a fifth next year.";
export const BOILER = "Subscribe to our newsletter for daily updates";

export function articleHtml(extra = ""): string {
  return `<!doctype html><html><head><title>Ferry Timetable Approved</title>
<meta name="description" content="Council approves a faster ferry timetable.">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"NewsArticle","headline":"Ferry Timetable Approved","author":{"@type":"Person","name":"Jo Marsh"},"datePublished":"2026-03-04"}</script>
<style>.x{color:red}</style></head><body>
<header><nav><a href="/">Home</a> <a href="/news">News</a></nav></header>
<main><article><h1>Ferry Timetable Approved</h1>
<p>${S1}</p><p>${S2}</p><p>${S3}</p><p>${S4}</p>
<ul><li>Peak departures every twelve minutes</li><li>Two new vessels ordered</li></ul>
<p>By Jo Marsh. Published 2026-03-04.</p>${extra}</article></main>
<aside>Related stories sidebar</aside>
<footer><p>${BOILER}</p></footer>
<script>var secret = "SHOULD_NOT_APPEAR";</script></body></html>`;
}

export function snap(id: string, html: string, over: Partial<RawSnapshot> = {}): RawSnapshot {
  return { id, url: `https://example.test/${id}`, finalUrl: `https://example.test/${id}`, status: 200, capturedAt: "2026-01-01T00:00:00Z", headers: {}, html, ...over };
}

export const BLOCK_HTML = `<!doctype html><html><head><title>Just a moment...</title></head><body><h1>Checking your browser</h1><p>Please wait while we verify you are human.</p></body></html>`;
