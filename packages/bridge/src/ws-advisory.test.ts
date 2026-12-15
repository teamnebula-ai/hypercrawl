/**
 * GHSA-37g9-w4hg-h9qr (high): `ws` 8.0.0–8.22.2 answers every ping with a pong without
 * a bound, so a peer can exhaust memory. Every copy of `ws` the runtime loads — the
 * bridge's own and the one puppeteer-core drives Chrome's DevTools socket with — must
 * be 8.22.3 or later.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const FIXED: [number, number, number] = [8, 22, 3];

function atLeast(version: string, min: [number, number, number]): boolean {
  const parts = version.split(".").map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < 3; i++) {
    if ((parts[i] ?? 0) !== min[i]) return (parts[i] ?? 0) > min[i]!;
  }
  return true;
}

function wsVersionFrom(fromModule: string): string {
  const require = createRequire(fromModule);
  return (JSON.parse(readFileSync(require.resolve("ws/package.json"), "utf8")) as { version: string }).version;
}

describe("ws advisory GHSA-37g9-w4hg-h9qr", () => {
  it("the bridge loads a patched ws", () => {
    expect(atLeast(wsVersionFrom(import.meta.url), FIXED)).toBe(true);
  });

  it("puppeteer-core loads a patched ws", () => {
    const fromAgent = createRequire(new URL("../../agent/package.json", import.meta.url));
    const puppeteerCore = fromAgent.resolve("puppeteer-core/package.json");
    expect(atLeast(wsVersionFrom(puppeteerCore), FIXED)).toBe(true);
  });
});
