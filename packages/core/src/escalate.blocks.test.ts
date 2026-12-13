import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assessBlock, blockMarkersIn, fetchWithEscalation, isWafAccessDenied, looksBlocked } from "./escalate.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "blocks");
const fixture = (kind: "blocked" | "ok", name: string): string =>
  readFileSync(join(FIXTURES, kind, `${name}.html`), "utf8");

/** Vendor challenge / denial pages, each with the signal family expected to fire. */
const BLOCKED: Array<[name: string, reason: RegExp]> = [
  ["cloudflare-managed-challenge", /^structural:cloudflare:/],
  ["cloudflare-block-1020", /^structural:cloudflare:verification|^text:you have been blocked/],
  ["datadome-captcha", /^structural:datadome:/],
  ["perimeterx-press-hold", /^structural:perimeterx:px-captcha/],
  ["akamai-access-denied", /^structural:akamai:reference/],
  ["imperva-incident", /^structural:imperva:incident-iframe/],
  ["aws-waf-challenge", /^vendor:awswaf:goku/],
  ["linkedin-authwall", /^structural:linkedin:/],
  ["generic-captcha-wall", /^weak:captcha/],
];

/** Normal pages that carry words or scripts the old substring detector flagged. */
const OK = [
  "product-recaptcha-v3", // reCAPTCHA v3 badge + api.js on a product page
  "datadome-tag-passed", // DataDome tag script on a page that loaded fine
  "news-access-denied", // article headlined and written about "access denied" / captchas
  "contact-form-captcha", // rich page with a captcha widget on the contact form
  "login-page", // thin sign-in page with a reCAPTCHA widget and "access denied?" hint
  "article-about-challenges", // prose quoting "checking your browser"
  "cf-protected-normal", // Turnstile on a newsletter form, CF JSD beacon, AWS WAF SDK var
];

describe("looksBlocked — vendor challenge fixtures", () => {
  it.each(BLOCKED)("%s is blocked", (name, reason) => {
    const html = fixture("blocked", name);
    const a = assessBlock(html, 200);
    expect(a.blocked).toBe(true);
    expect(a.reasons.some((r) => reason.test(r))).toBe(true);
    expect(looksBlocked(html)).toBe(true);
    expect(looksBlocked(html, 200)).toBe(true);
  });

  it("recognises the Akamai denial page as WAF access denied (residential skip), not other vendors", () => {
    expect(isWafAccessDenied(fixture("blocked", "akamai-access-denied"))).toBe(true);
    expect(isWafAccessDenied(fixture("blocked", "cloudflare-managed-challenge"))).toBe(false);
    expect(isWafAccessDenied(fixture("blocked", "datadome-captcha"))).toBe(false);
    expect(isWafAccessDenied(fixture("ok", "news-access-denied"))).toBe(false);
  });
});

describe("looksBlocked — false-positive traps", () => {
  it.each(OK)("%s is not blocked", (name) => {
    const html = fixture("ok", name);
    expect(assessBlock(html, 200)).toEqual({ blocked: false, reasons: [] });
    expect(looksBlocked(html)).toBe(false);
    expect(blockMarkersIn(html)).toEqual([]);
  });

  it("does not match the reCAPTCHA / hCaptcha brand names as the weak `captcha` marker", () => {
    const stub = (text: string) => `<html><head><title>Note</title></head><body><h1>Note</h1><p>${text}</p></body></html>`;
    expect(looksBlocked(stub("Protected by reCAPTCHA. Powered by hCaptcha."))).toBe(false);
    expect(looksBlocked(stub("Please solve the captcha to continue."))).toBe(true);
  });

  it("ignores markers that only appear inside scripts, styles and templates", () => {
    const body = "<h1>Store</h1><p>" + "Plenty of real product copy here. ".repeat(30) + "</p>";
    for (const wrap of [
      `<script>var t="Access Denied captcha are you a human";</script>`,
      `<style>/* captcha access denied */ .x{}</style>`,
      `<template><p>Access Denied. Please complete the captcha.</p></template>`,
      `<noscript>Are you a human? Complete the captcha.</noscript>`,
    ]) {
      expect(looksBlocked(`<html><head><title>Store</title></head><body>${body}${wrap}</body></html>`)).toBe(false);
    }
  });

  it("blocks a weak marker in a short title/h1 of a non-rich page, but not of a rich one", () => {
    const thinish = `<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>${"Your request could not be completed at this time. ".repeat(12)}</p></body></html>`;
    expect(looksBlocked(thinish)).toBe(true);
    const rich = `<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>${"<p>A long-form review of the film Access Denied, its cast, its plot and its reception among critics and audiences alike.</p>".repeat(30)}</body></html>`;
    expect(looksBlocked(rich)).toBe(false);
  });
});

describe("looksBlocked — HTTP status", () => {
  const normal = fixture("ok", "product-recaptcha-v3");

  it.each([403, 429, 503, 999])("blocks a normal-looking body served with HTTP %i", (status) => {
    expect(looksBlocked(normal, status)).toBe(true);
    expect(assessBlock(normal, status).reasons).toEqual([`status:${status}`]);
  });

  it.each([200, 201, 204, 301, 404, 500, undefined])("does not block a normal body on status %s", (status) => {
    expect(looksBlocked(normal, status)).toBe(false);
  });
});

describe("fetchWithEscalation — status plumbing", () => {
  const normal = fixture("ok", "datadome-tag-passed");

  it("escalates when the direct fetch returns a normal body with HTTP 403", async () => {
    const fetchHtml = vi.fn(async (_u: string, proxy?: string) => (proxy ? { html: normal, status: 200 } : { html: normal, status: 403 }));
    const r = await fetchWithEscalation("https://x.test", { fetchHtml, residentialProxy: "http://resi" });
    expect(r).toEqual({ html: normal, escalated: true, blocked: false, via: "residential", status: 200 });
    expect(fetchHtml).toHaveBeenCalledTimes(2);
  });

  it("keeps a normal page served direct with HTTP 200 (no escalation for a DataDome tag)", async () => {
    const fetchHtml = vi.fn(async () => ({ html: normal, status: 200 }));
    const r = await fetchWithEscalation("https://x.test", { fetchHtml, residentialProxy: "http://resi" });
    expect(r).toEqual({ html: normal, escalated: false, blocked: false, via: "direct", status: 200 });
    expect(fetchHtml).toHaveBeenCalledOnce();
  });

  it("judges unblocker and captcha results with their status too", async () => {
    const captcha = fixture("blocked", "generic-captcha-wall");
    const fetchHtml = vi.fn(async () => captcha);
    const captchaFetch = vi.fn(async () => ({ html: normal, status: 429 }));
    const unblockerFetch = vi.fn(async () => ({ html: normal, status: 200 }));
    const r = await fetchWithEscalation("https://x.test", { fetchHtml, captchaFetch, unblockerFetch });
    expect(captchaFetch).toHaveBeenCalledOnce();
    expect(r).toEqual({ html: normal, escalated: true, blocked: false, via: "unblocker", status: 200 });
  });

  it("reports the status of a still-blocked best attempt", async () => {
    const fetchHtml = vi.fn(async () => ({ html: normal, status: 503 }));
    const r = await fetchWithEscalation("https://x.test", { fetchHtml });
    expect(r).toEqual({ html: normal, escalated: false, blocked: true, via: "direct", status: 503 });
  });
});

describe("HYPERCRAWL_BLOCK_DETECTION=legacy", () => {
  afterEach(() => {
    delete process.env.HYPERCRAWL_BLOCK_DETECTION;
  });

  it("restores the old whole-document substring detector", () => {
    const trap = fixture("ok", "datadome-tag-passed");
    expect(looksBlocked(trap)).toBe(false);
    process.env.HYPERCRAWL_BLOCK_DETECTION = "legacy";
    expect(looksBlocked(trap)).toBe(true);
    expect(blockMarkersIn(trap)).toContain("datadome");
    expect(isWafAccessDenied(fixture("ok", "news-access-denied"))).toBe(true);
  });
});
