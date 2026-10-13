/**
 * Live account probe — the real work behind `account verify`. Opens a pooled
 * account's session in our stealth browser (pinned to its sticky exit), runs a
 * NATIVE capture against a canonical public profile for the platform, and reports
 * whether native actually returned data. That's the signal `verifyAccount` writes
 * back as health: a captured cookie jar that no longer authenticates fails here,
 * so a dead login is caught at enrollment instead of on the first real request.
 *
 * Smoke-only (browser + proxy + a real session); the health-transition logic it
 * feeds is unit-tested separately in cli/account.ts.
 */

import { withDrivablePage } from "@hypercrawl/core";
import {
  platformFetchDefault,
  captureJsonAfterNavigate,
  captureAllJsonAfterNavigate,
  type CaptureablePage,
} from "@hypercrawl/platforms";
import type { StorageState } from "@hypercrawl/registry";
import { resolveNativeProxy } from "./browser-capture.js";

type Env = Record<string, string | undefined>;

/** A well-known public profile per platform to prove a session authenticates. */
export const CANONICAL_URL: Record<string, string> = {
  instagram: "https://www.instagram.com/instagram/",
  x: "https://x.com/X",
  facebook: "https://www.facebook.com/facebook",
  linkedin: "https://www.linkedin.com/in/williamhgates",
  tiktok: "https://www.tiktok.com/@tiktok",
};

/**
 * Drive `storageState` to the platform's canonical profile and return true when
 * the native provider extracts records from it. Never throws — any failure is a
 * false (treat as "did not verify"), so the caller cools the account rather than
 * trusting it.
 */
export async function probeAccount(
  env: Env,
  platform: string,
  storageState: StorageState,
  proxyUrl?: string,
): Promise<boolean> {
  // The pool contains exported cookies; never replay a LinkedIn account to probe it.
  if (platform.toLowerCase() === "linkedin") return false;
  const url = CANONICAL_URL[platform];
  if (!url) return false;

  let page: unknown;
  let close: () => Promise<void> = async () => {};
  try {
    const proxy = resolveNativeProxy(env, proxyUrl);
    const opened = await withDrivablePage({ proxy, backend: "puppeteer", headless: true, storageState });
    page = opened.page;
    close = opened.close;
  } catch {
    return false;
  }
  try {
    return await probeOnPage(page, url);
  } catch {
    return false;
  } finally {
    await close();
  }
}

/**
 * Run the native capture for `url` on an already-open logged-in page; true when
 * the native engine extracted records. Shared by probeAccount and the
 * account-pinned verify (account-browser.ts), which opens its own page.
 */
export async function probeOnPage(page: unknown, url: string): Promise<boolean> {
  const nudge = async () => {
    await (page as { mouse: { wheel: (o: { deltaY: number }) => Promise<void> } }).mouse.wheel({ deltaY: 3000 });
  };
  const browserCapture = (u: string, m: string) =>
    captureJsonAfterNavigate(page as CaptureablePage, u, m, { tries: 24, intervalMs: 2000, nudge });
  const browserCaptureAll = (u: string, m: string, maxPages = 8) =>
    captureAllJsonAfterNavigate(page as CaptureablePage, u, m, { tries: 24, intervalMs: 2000, maxPages, nudge });
  const browserRenderHtml = async (u: string) => {
    const p = page as {
      goto: (uu: string, o?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
      content: () => Promise<string>;
    };
    await p.goto(u, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
    const h = await p.content().catch(() => null);
    return typeof h === "string" && h.length > 0 ? h : null;
  };

  const res = await platformFetchDefault(url, { browserCapture, browserCaptureAll, browserRenderHtml });
  return !!res && res.engine === "native" && res.records.length > 0;
}

