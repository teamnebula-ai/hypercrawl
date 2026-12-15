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

  it("blocks a weak marker on a thin flat page, but not on a page with content or origin structure", () => {
    const thin = `<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>${"Your request could not be completed at this time. ".repeat(6)}</p></body></html>`;
    expect(looksBlocked(thin)).toBe(true);
    // The same words on an origin page (site header, navigation, footer) are content.
    const origin = `<html><head><title>Access denied when signing in?</title></head><body><header><a href="/">Acme</a> <a href="/help">Help</a> <a href="/account">Account</a></header><main><h1>Access denied when signing in?</h1><p>Reset your password from the sign-in page, then try again.</p></main><footer>Acme Inc.</footer></body></html>`;
    expect(looksBlocked(origin)).toBe(false);
    const rich = `<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>${"<p>A long-form review of the film Access Denied, its cast, its plot and its reception among critics and audiences alike.</p>".repeat(30)}</body></html>`;
    expect(looksBlocked(rich)).toBe(false);
  });
});

describe("looksBlocked — use vs mention and origin structure", () => {
  const flat = (body: string, title = "Notice") =>
    `<html><head><title>${title}</title></head><body><div class="box">${body}` +
    `<p>This notice was generated automatically for the request you just made to this address.</p></div></body></html>`;
  const site = (body: string, title = "Help") =>
    `<html><head><title>${title}</title><meta property="og:type" content="article"></head><body>` +
    `<header><a href="/">Acme</a> <a href="/help">Help</a> <a href="/shop">Shop</a></header>` +
    `<main>${body}</main><footer>Acme Inc.</footer></body></html>`;

  it("reads quoted challenge phrases as mentions, unquoted ones as the page speaking", () => {
    expect(looksBlocked(flat("<p>Checking your browser before accessing the site.</p>"))).toBe(true);
    expect(looksBlocked(flat("<p>Seeing \u201cChecking your browser before accessing\u201d? Clear your cookies.</p>"))).toBe(false);
    expect(looksBlocked(flat('<p>If a page says "Pardon our interruption", allow scripts.</p>'))).toBe(false);
    expect(looksBlocked(flat("<blockquote>Pardon our interruption</blockquote><p>That is what our users saw.</p>"))).toBe(false);
  });

  it("ignores challenge markup quoted in code samples", () => {
    const docs = site("<h1>Detecting challenges</h1><p>Challenge pages load a script from <code>/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1</code>.</p><pre>window._cf_chl_opt = {cType: 'managed'}</pre>");
    expect(assessBlock(docs, 200).reasons).toEqual([]);
  });

  it("ignores phrases and vendor scripts on a page with origin structure", () => {
    expect(looksBlocked(site("<h1>Verify you are human</h1><p>Our HumanCheck component renders a verification prompt.</p>"))).toBe(false);
    const withImperva = site("<h1>Compare quotes</h1><p>Answer a few questions.</p>") .replace("</body>", '<script src="/_Incapsula_Resource?SWJIYLWA=abc"></script></body>');
    expect(looksBlocked(withImperva)).toBe(false);
    // The same vendor script on a flat, near-empty document is an interstitial.
    expect(looksBlocked(flat('<p>One moment.</p><script src="/_Incapsula_Resource?SWJIYLWA=abc"></script>'))).toBe(true);
  });

  it("blocks a refusal with a support reference even inside the site template at HTTP 200", () => {
    const soft = site("<h1>Access to this page has been blocked</h1><p>We detected unusual activity from your connection.</p><p>Support ID: <code>HR-7731-0b9e44c2</code></p>", "Hollins Reed | Home");
    const a = assessBlock(soft, 200);
    expect(a.blocked).toBe(true);
    expect(a.reasons).toContain("text:denial-with-reference");
    // Quoting such a message in a support thread is a mention.
    const thread = site('<h1>Blocked at checkout?</h1><p>I got "Your request was blocked. Reference ID: 18.2f3a.1700" — any ideas?</p>');
    expect(looksBlocked(thread, 200)).toBe(false);
  });

  it("does not treat a text-light embed with an input form as a contentless stub", () => {
    const embed = `<html><head><title>Leave a review</title></head><body><form method="post"><textarea name="body"></textarea><button>Post</button></form></body></html>`;
    expect(looksBlocked(embed, 200)).toBe(false);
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

/**
 * Phase 4 R2: HTTP-200 interstitials and SPA shells from the live corpus (scrubbed,
 * minimised copies under __fixtures__/blocks/{blocked,ok}/live-*). The synthetic
 * variants next to each check that the signal is the general one, not the fixture.
 */
describe("looksBlocked — HTTP-200 interstitials (live corpus)", () => {
  const LIVE_BLOCKED: Array<[name: string, reason: RegExp]> = [
    ["live-captcha-real-user", /^text:verify-real-user|^vendor:captcha-gate/],
    ["live-akamai-incident-contact", /^structural:akamai:reference/],
    ["live-fastly-client-challenge", /^structural:fastly:client-challenge|^heading:client challenge/],
  ];
  it.each(LIVE_BLOCKED)("%s is blocked at HTTP 200", (name, reason) => {
    const html = fixture("blocked", name);
    const a = assessBlock(html, 200);
    expect(a.blocked).toBe(true);
    expect(a.reasons.some((r) => reason.test(r))).toBe(true);
  });

  it.each(["live-spa-root-shell", "live-sveltekit-shell", "live-unsupported-browser"])(
    "%s is not blocked",
    (name) => {
      const html = fixture("ok", name);
      expect(assessBlock(html, 200)).toEqual({ blocked: false, reasons: [] });
      expect(looksBlocked(html, 200)).toBe(false);
    },
  );

  const flat = (title: string, body: string, head = "") =>
    `<html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;

  it("reads 'confirm / prove you are a real user / person' as a challenge phrase", () => {
    expect(looksBlocked(flat("Hold on", "<h1>Please prove you're a real person.</h1>"))).toBe(true);
    expect(looksBlocked(flat("Security", "<p>Confirm that you are a real user to continue.</p>"))).toBe(true);
    // The same words in a rich article are a mention.
    const article = `<html><head><title>Bots</title></head><body><header><a href="/">N</a><a href="/a">A</a><a href="/b">B</a></header><main><h1>How sites ask you to prove you are a real user</h1>${"<p>Long reporting on bot detection and the prompts readers see across the web today.</p>".repeat(25)}</main></body></html>`;
    expect(looksBlocked(article)).toBe(false);
  });

  it("blocks a flat page that is only a captcha widget (any vendor), not a form that uses one", () => {
    const gate = (script: string, widget: string) =>
      flat("Welcome", `<div class="logo"></div><h1>Almost there</h1>${widget}<script src="${script}" async></script>`);
    expect(looksBlocked(gate("https://js.hcaptcha.com/1/api.js", '<div class="h-captcha" data-sitekey="x"></div>'))).toBe(true);
    expect(looksBlocked(gate("https://challenges.cloudflare.com/turnstile/v0/api.js", '<div class="cf-turnstile"></div>'))).toBe(true);
    expect(looksBlocked(gate("https://www.google.com/recaptcha/api.js", '<div id="c"></div>'))).toBe(true);
    // A newsletter / sign-up form protected by the same widget is the page itself.
    const form = flat("Sign up", '<h1>Sign up</h1><form><input type="email" name="e"><div class="h-captcha"></div><button>Join</button></form><script src="https://js.hcaptcha.com/1/api.js"></script>');
    expect(looksBlocked(form)).toBe(false);
  });

  it("recognises an Akamai reference id quoted as an incident / reference number", () => {
    for (const label of ["Incident Number:", "Reference ID:", "Reference #"]) {
      expect(looksBlocked(flat("Unavailable", `<h1>Sorry</h1><p>${label} 18.9c2a1b17.1712345678.5d6e7f8</p>`), 200)).toBe(true);
    }
  });

  it("treats a challenge-path script on a near-empty page as an interstitial, not on a content page", () => {
    const shell = flat("Loading", `<h1>Loading</h1><div id="msg"></div><script src="/_fs-ch-Zz9Yy8Xx7/script.js"></script>`);
    expect(looksBlocked(shell, 200)).toBe(true);
    const content = `<html><head><title>Store</title></head><body><header><a href="/">S</a><a href="/c">C</a><a href="/d">D</a></header><main><h1>Store</h1>${"<p>Real product copy, prices, reviews and specifications of the item for sale.</p>".repeat(20)}</main><script src="/_fs-ch-Zz9Yy8Xx7/script.js"></script></body></html>`;
    expect(looksBlocked(content, 200)).toBe(false);
  });

  it("still escalates an anti-bot stub with no publisher metadata or readable copy", () => {
    expect(looksBlocked("<html><head><title>x</title></head><body><div id='root'></div><script src='/a.js'></script></body></html>", 200)).toBe(true);
    // Publisher metadata alone does not rescue a page that also shows a challenge.
    const withMeta = flat("Just a moment...", "<div id='root'></div>", '<meta property="og:title" content="Shop">');
    expect(looksBlocked(withMeta, 200)).toBe(true);
  });
});
