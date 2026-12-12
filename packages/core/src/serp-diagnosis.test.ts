/**
 * @hypercrawl/core — serp-diagnosis.test.ts
 *
 * Cover for the SERP failure that was invisible to the existing block detection, as
 * observed on a production host 2026-09-14: SearXNG answering honestly ("every upstream
 * engine is rate-limiting me") while the caller was told only, and misleadingly, that
 * it had been served "a challenge/interstitial".
 *
 * The sibling failure — an engine answering a DIFFERENT question with a well-formed
 * 200 — is already covered by `serpResultsOffTopic` in serp.test.ts.
 */

import { describe, it, expect } from "vitest";
import { searxngUnresponsiveEngines } from "./serp.js";

/** The exact body the VM returned for an SBIR query on 2026-09-14. */
const SEARXNG_ALL_ENGINES_DOWN = JSON.stringify({
  query: "SBIR Phase II award",
  results: [],
  answers: [],
  unresponsive_engines: [
    ["brave", "Suspended: too many requests"],
    ["duckduckgo", "CAPTCHA"],
    ["google cse", "Suspended: too many requests"],
    ["startpage", "Suspended: CAPTCHA"],
  ],
});

describe("searxngUnresponsiveEngines", () => {
  it("names the engines and why they refused", () => {
    expect(searxngUnresponsiveEngines(SEARXNG_ALL_ENGINES_DOWN)).toEqual([
      "brave: Suspended: too many requests",
      "duckduckgo: CAPTCHA",
      "google cse: Suspended: too many requests",
      "startpage: Suspended: CAPTCHA",
    ]);
  });

  it("returns nothing for a healthy response, HTML, or junk", () => {
    expect(searxngUnresponsiveEngines(JSON.stringify({ results: [{ url: "https://a.test" }] }))).toEqual([]);
    expect(searxngUnresponsiveEngines("<html><body>not json</body></html>")).toEqual([]);
    expect(searxngUnresponsiveEngines("")).toEqual([]);
  });

  it("tolerates a bare-string engine list", () => {
    expect(searxngUnresponsiveEngines(JSON.stringify({ unresponsive_engines: ["bing"] }))).toEqual(["bing"]);
  });
});
