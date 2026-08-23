/**
 * Manual parity run (NOT CI): the strangler decision tool. Runs a platform's
 * NATIVE engine and its Apify BRIDGE against the same URL and scores them with
 * the parity gate (parity.ts). A platform's bridge is removed once native clears
 * this across representative URLs.
 *
 * Native needs a residential proxy; the bridge needs an Apify token. Both cost —
 * this is a deliberate, manual run:
 *
 *   HYPERCRAWL_NATIVE_PROXY=http://user:pass@host:port \
 *   HYPERCRAWL_APIFY_TOKEN=apify_... \
 *     npx tsx scripts/parity-check.ts <profile-url> [key,fields]
 *
 * e.g. ... scripts/parity-check.ts https://www.tiktok.com/@nasa desc,stats
 */

import { buildBrowserCapture, buildBrowserCaptureAll, buildBrowserRenderHtml } from "../packages/mcp-server/src/browser-capture.js";
import { platformFetchDefault, resolveProviderByUrl, compareParity } from "@hypercrawl/platforms";

const url = process.argv[2];
if (!url) {
  console.error("Usage: parity-check.ts <profile-url> [comma,separated,key,fields]");
  process.exit(1);
}
const provider = resolveProviderByUrl(url);
if (!provider) {
  console.error(`No provider matches ${url}`);
  process.exit(1);
}

// Default key fields to compare per platform (override via argv[3]).
const DEFAULT_KEYS: Record<string, string[]> = {
  tiktok: ["desc"],
  instagram: ["caption"],
  x: ["text"],
  facebook: ["text"],
};
const keyFields = (process.argv[3]?.split(",").filter(Boolean)) ?? DEFAULT_KEYS[provider.id] ?? ["text"];

const apifyToken = process.env.HYPERCRAWL_APIFY_TOKEN ?? process.env.APIFY_TOKEN;
if (!process.env.HYPERCRAWL_NATIVE_PROXY && !process.env.HYPERCRAWL_PROXY) {
  console.error("Set HYPERCRAWL_NATIVE_PROXY for the native run.");
  process.exit(1);
}
if (!apifyToken) {
  console.error("Set HYPERCRAWL_APIFY_TOKEN for the bridge run.");
  process.exit(1);
}

// Native-only context (browser seams, NO apify token -> no bridge fallback).
const nativeCtx = {
  browserCapture: buildBrowserCapture(process.env),
  browserCaptureAll: buildBrowserCaptureAll(process.env),
  browserRenderHtml: buildBrowserRenderHtml(process.env),
};
// Bridge-only context (apify token, NO browser seams -> native yields null -> bridge).
const bridgeCtx = { apifyToken };

console.error(`[parity] running native + bridge for ${provider.id} @ ${url} …`);
const [native, bridge] = await Promise.all([
  platformFetchDefault(url, nativeCtx),
  platformFetchDefault(url, bridgeCtx),
]);

const report = compareParity(provider.id, native, bridge, keyFields);
console.log(
  JSON.stringify(
    {
      url,
      platform: provider.id,
      keyFields,
      nativeEngine: native?.engine ?? null,
      bridgeEngine: bridge?.engine ?? null,
      report,
    },
    null,
    2,
  ),
);
process.exit(report.verdict === "pass" ? 0 : 1);
