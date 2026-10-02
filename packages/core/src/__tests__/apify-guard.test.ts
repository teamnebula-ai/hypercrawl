import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Every call to the Apify HTTP API must go through the sanctioned wrapper in
// packages/core/src/apify.ts. TMN-1813 AC 6: "Do not call Apify directly;
// preserve HyperCrawl as the sanctioned routing layer." A grep test is the
// smallest thing that catches a regression — a second copy of the api.apify.com
// URL string, in any package, is the exact regression we're preventing.
//
// The wrapper file (apify.ts) is the one legitimate call site. Its test file
// (apify.test.ts) can mock the wrapper without ever mentioning the URL, and
// the docs directory can name the endpoint as documentation. The guard here
// permits only apify.ts to hold the raw URL.

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const APIFY_HOST_RE = /api\.apify\.com/;
const ALLOWED = new Set<string>([
  // The one sanctioned wrapper. Any other file that hits the Apify API is a
  // policy violation — reroute it through apifyFetchMarkdown().
  "packages/core/src/apify.ts",
  // This file (the guard itself) names the URL in its regex and comments; it
  // is the enforcer, not a violator.
  "packages/core/src/__tests__/apify-guard.test.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const full = join(dir, name);
    const s = statSync(full);
    if (s.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe("Apify routing guard (TMN-1813 AC 6)", () => {
  it("only packages/core/src/apify.ts references api.apify.com", () => {
    const files = walk(join(REPO_ROOT, "packages"));
    const offenders: string[] = [];
    for (const f of files) {
      const rel = relative(REPO_ROOT, f).replace(/\\/g, "/");
      if (ALLOWED.has(rel)) continue;
      const body = readFileSync(f, "utf8");
      if (APIFY_HOST_RE.test(body)) offenders.push(rel);
    }
    expect(offenders, `route through apifyFetchMarkdown() in packages/core/src/apify.ts`).toEqual([]);
  });
});
