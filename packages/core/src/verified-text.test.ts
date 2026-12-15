import { describe, it, expect } from "vitest";
import {
  verifyNeedleInMainText,
  textVerifiedEnabled,
  TEXT_VERIFIED_CONFIDENCE,
} from "./verified-text.js";

const page = (body: string, head = "<title>Acme Store</title>"): string =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

const NAV = `<header><nav><a href="/a">Acme Widget Pro</a><a href="/b">Deals</a><a href="/c">Help</a></nav></header>`;
const FOOT = `<footer><p>Copyright Acme. Acme Widget Pro is a trademark of Acme Corp.</p></footer>`;
const FILLER =
  "<p>The widget ships in two weeks and carries a one year warranty. Returns are accepted within thirty days of delivery for any reason at all.</p>";

describe("verifyNeedleInMainText: accepts", () => {
  it("claims a needle found in a main-content paragraph, with the span and its context", () => {
    const html = page(
      `${NAV}<main><h1>Widgets</h1><p>Intro text about widgets and how they are made at our factory.</p>` +
        `<p>The Acme Widget Pro costs $49 and ships free.</p><p>Closing remarks about shipping.</p>${FILLER}</main>${FOOT}`,
    );
    const r = verifyNeedleInMainText(html, "Acme Widget Pro");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.match).toBe("Acme Widget Pro");
    expect(r.payload.text).toContain("costs $49");
    expect(r.payload.context).toContain("Intro text about widgets");
    expect(r.payload.context).toContain("Closing remarks");
    expect(r.payload.context.length).toBeLessThanOrEqual(1500);
    expect(r.payload.verified).toBe("main-text");
    expect(r.payload.confidence).toBe(TEXT_VERIFIED_CONFIDENCE);
    expect(TEXT_VERIFIED_CONFIDENCE).toBeLessThan(1);
    expect(TEXT_VERIFIED_CONFIDENCE).toBeGreaterThan(0);
  });

  it("matches ignoring case, entities and whitespace, and returns the page's own spelling", () => {
    const html = page(`<main>${FILLER}<p>Visit the CAF&Eacute;   Royal\n on   Main Street today.</p>${FILLER}</main>`);
    const r = verifyNeedleInMainText(html, "café royal");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.match.toLowerCase()).toContain("royal");
  });

  it("accepts a needle in a table cell or list item of the main region", () => {
    const html = page(`<main>${FILLER}<table><tr><th>SKU</th><td>RW-1042</td></tr></table>${FILLER}</main>`);
    expect(verifyNeedleInMainText(html, "RW-1042").ok).toBe(true);
  });

  it("falls back to body when there is no main/article landmark, still excluding chrome", () => {
    const html = page(`${NAV}<div><p>${"Real body copy sentence. ".repeat(12)}Quantum Gadget 9 is here.</p></div>${FOOT}`);
    expect(verifyNeedleInMainText(html, "Quantum Gadget 9").ok).toBe(true);
  });

  it("accepts a needle in the body heading, which is main content", () => {
    const html = page(`<main><h1>Quantum Gadget 9 review</h1>${FILLER}${FILLER}</main>`);
    expect(verifyNeedleInMainText(html, "Quantum Gadget 9").ok).toBe(true);
  });
});

describe("verifyNeedleInMainText: header blocks", () => {
  it("finds a title h1 inside an article <header> that also holds byline text (no glued words)", () => {
    // Shape: an article header whose inline byline/comment-count runs straight into the h1.
    const html = page(
      `${NAV}<main><article><div class="article-top"><header class="article-header">` +
        `<ul><li><span>Jane Roe</span><span>Dec 9, 2026</span></li><li><a href="#c"><span>0 comments</span></a></li></ul>` +
        `<h1>Meet The Brand-New Widget Book</h1></header></div>${FILLER}${FILLER}</article></main>${FOOT}`,
    );
    const r = verifyNeedleInMainText(html, "Meet The Brand-New Widget Book");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.text).toBe("Meet The Brand-New Widget Book");
  });
});

describe("verifyNeedleInMainText: rejects", () => {
  const reject = (html: string, needle: string): string => {
    const r = verifyNeedleInMainText(html, needle);
    expect(r.ok).toBe(false);
    return r.ok ? "" : r.reason;
  };

  it("rejects an empty needle", () => {
    expect(reject(page(`<main>${FILLER}${FILLER}</main>`), "  ")).toBe("no-needle");
  });

  it("rejects a needle that only appears in nav and footer chrome", () => {
    const html = page(`${NAV}<main>${FILLER}${FILLER}</main>${FOOT}`);
    expect(reject(html, "Acme Widget Pro")).toBe("not-in-main");
  });

  it("rejects a needle only in aside, breadcrumb, cookie banner or sidebar blocks", () => {
    for (const chrome of [
      `<aside><p>Related: Acme Widget Pro</p></aside>`,
      `<div class="breadcrumb"><span>Home</span> / <span>Acme Widget Pro</span></div>`,
      `<div id="cookie-banner"><p>We use cookies for Acme Widget Pro.</p></div>`,
      `<div class="sidebar"><p>Popular: Acme Widget Pro</p></div>`,
      `<div role="navigation"><p>Acme Widget Pro</p></div>`,
    ]) {
      const html = page(`<main>${chrome}${FILLER}${FILLER}</main>`);
      expect(reject(html, "Acme Widget Pro")).toBe("not-in-main");
    }
  });

  it("rejects a needle that is only in the title and meta description", () => {
    const html = page(`<main>${FILLER}${FILLER}</main>`, `<title>Acme Widget Pro | Acme</title><meta name="description" content="Buy the Acme Widget Pro"><meta property="og:title" content="Acme Widget Pro">`);
    expect(reject(html, "Acme Widget Pro")).toBe("not-in-main");
  });

  it("rejects a needle only inside script, style, hidden or template content", () => {
    const html = page(
      `<main>${FILLER}${FILLER}<script>var n="Acme Widget Pro";</script><div hidden>Acme Widget Pro</div><template>Acme Widget Pro</template></main>`,
    );
    expect(reject(html, "Acme Widget Pro")).toBe("not-in-main");
  });

  it("requires whole tokens: no match inside a longer word or number", () => {
    const html = page(`<main><p>${"Important support notes for travellers. ".repeat(6)}Order 1420 was shipped.</p></main>`);
    expect(reject(html, "port")).toBe("not-in-main");
    expect(reject(html, "142")).toBe("not-in-main");
    expect(verifyNeedleInMainText(html, "1420").ok).toBe(true);
  });

  it("rejects a blocked page even when the needle is in its visible text", () => {
    const html = `<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don't have permission to access "Acme Widget Pro" on this server.<P>Reference&#32;&#35;18&#46;5a3c1702&#46;1700000000&#46;1b2c3d4e</BODY></HTML>`;
    expect(reject(html, "Acme Widget Pro")).toBe("blocked");
  });

  it("rejects a soft 404 that echoes the needle", () => {
    const html = page(
      `${NAV}<main><h1>404</h1><p>Sorry, we could not find "Acme Widget Pro". The page you requested may have moved. Try searching or browse our categories below.</p>${FILLER}${FILLER}</main>${FOOT}`,
      "<title>Page not found | Acme</title>",
    );
    expect(reject(html, "Acme Widget Pro")).toBe("soft-404");
  });

  it("rejects an empty app shell, even when the needle sits in its noscript text", () => {
    const html = page(
      `<div id="root"></div><noscript>You need to enable JavaScript to run Acme Widget Pro.</noscript><script src="/app.js"></script>`,
    );
    const why = reject(html, "Acme Widget Pro");
    expect(["blocked", "app-shell", "thin", "not-in-main"]).toContain(why);
  });

  it("rejects a login wall that mentions the needle", () => {
    const html = page(
      `<main><h1>Sign in to continue</h1><form><input type="email"><input type="password"><button>Sign in</button></form><p>Sign in to view Acme Widget Pro pricing.</p></main>`,
    );
    expect(reject(html, "Acme Widget Pro")).toBe("auth-wall");
  });

  it("rejects when the page has too little main text to trust a match", () => {
    const html = page(`${NAV}<main><p>Acme Widget Pro is here.</p></main>${FOOT}`);
    expect(["blocked", "thin"]).toContain(reject(html, "Acme Widget Pro"));
  });
});

describe("textVerifiedEnabled", () => {
  it("is on by default and off with HYPERCRAWL_DATA_TEXT_VERIFIED=0", () => {
    expect(textVerifiedEnabled({})).toBe(true);
    expect(textVerifiedEnabled({ HYPERCRAWL_DATA_TEXT_VERIFIED: "1" })).toBe(true);
    expect(textVerifiedEnabled({ HYPERCRAWL_DATA_TEXT_VERIFIED: "0" })).toBe(false);
  });
});
