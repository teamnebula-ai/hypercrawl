import { describe, expect, it } from "vitest";
import { scrubHeaders, scrubText, scrubUrl } from "./scrub.js";
import { emptyManifest, entryId, sha256, validateManifest, type CorpusEntry } from "./corpus.js";
import { dataContains, valuesMatch } from "./match.js";
import { parseList } from "../capture.js";
import { applyOverride } from "./label.js";

describe("scrubText", () => {
  it("keeps JSON string escapes valid around redacted e-mail addresses and mailto links", () => {
    const blob = JSON.stringify({ html: '<a href="mailto:jane.doe@corp.example">us</a>' }) +
      '\n{"content":"at \\u003c/span\\u003ejane.doe@corp.example\\u003c/span\\u003e"}';
    const out = scrubText(blob);
    expect(out).not.toContain("jane.doe");
    for (const line of out.split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    expect(JSON.parse(out.split("\n")[1]!).content).toBe("at </span>REDACTED@example.invalid</span>");
  });

  it("keeps the JSON escape before a closing quote when redacting a credential parameter", () => {
    const blob = JSON.stringify({ code: 'success_url="https://shop.example/ok?session_id=abc123def"' });
    const out = scrubText(blob);
    expect(out).not.toContain("abc123def");
    expect(JSON.parse(out).code).toBe('success_url="https://shop.example/ok?session_id=REDACTED"');
  });

  it("redacts e-mail addresses and mailto links but keeps retina asset names", () => {
    const out = scrubText('<a href="mailto:jane.doe@corp.example">jane.doe@corp.example</a> <img src="/logo@2x.png">');
    expect(out).not.toContain("jane.doe");
    expect(out).toContain("logo@2x.png");
  });

  it("redacts phone numbers without touching prices, dates or ids", () => {
    const out = scrubText("Call +1 (415) 555-0132 or 415-555-0199 or (212) 555-0100. Price $1,299.00, 2026-12-12, SKU 12345678");
    expect(out).not.toMatch(/555-01/);
    expect(out).toContain("$1,299.00");
    expect(out).toContain("2026-12-12");
    expect(out).toContain("12345678");
    expect(scrubText('<a href="tel:+14155550132">x</a>')).not.toContain("4155550132");
    expect(scrubText('{"value":"1-866-555-0150"}')).not.toContain("555-0150");
  });

  it("redacts JWTs, cloud keys and credential query parameters", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const out = scrubText(`${jwt} AKIAABCDEFGHIJKLMNOP https://x.test/a?token=abc123&page=2&X-Amz-Signature=deadbeef`);
    expect(out).not.toContain(jwt);
    expect(out).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("deadbeef");
    expect(out).toContain("page=2");
  });

  it("redacts CSRF meta tags, hidden token inputs, nonces and JSON secrets", () => {
    const html =
      '<meta name="csrf-token" content="s3cr3tvalue"><input type="hidden" name="authenticity_token" value="tok999">' +
      '<script nonce="n0nce">{"csrfToken":"abcdef123","sessionId":"sess-7788aa","title":"Keep me"}</script>';
    const out = scrubText(html);
    for (const secret of ["s3cr3tvalue", "tok999", "n0nce", "abcdef123", "sess-7788aa"]) expect(out).not.toContain(secret);
    expect(out).toContain("Keep me");
  });
});

describe("scrubUrl / scrubHeaders", () => {
  it("drops userinfo and credential params from URLs", () => {
    const u = scrubUrl("https://user:pass@shop.test/p/1?sid=abc&color=red#access_token=zzz&x=1");
    expect(u).not.toContain("user:pass");
    expect(u).not.toContain("abc");
    expect(u).not.toContain("zzz");
    expect(u).toContain("color=red");
  });

  it("keeps only allow-listed headers and cookie names, never cookie values", () => {
    const h = scrubHeaders([
      ["Set-Cookie", "datadome=VALUE123; Path=/; Secure"],
      ["set-cookie", "__cf_bm=OTHERVALUE; HttpOnly"],
      ["Authorization", "Bearer abc"],
      ["Cookie", "a=b"],
      ["Server", "cloudflare"],
      ["X-Request-Id", "req-1"],
      ["cf-mitigated", "challenge"],
    ]);
    expect(h["set-cookie-names"]).toBe("datadome, __cf_bm");
    expect(JSON.stringify(h)).not.toMatch(/VALUE123|OTHERVALUE|Bearer|req-1/);
    expect(h.server).toBe("cloudflare");
    expect(h["cf-mitigated"]).toBe("challenge");
    expect(h.authorization).toBeUndefined();
  });
});

function entry(over: Partial<CorpusEntry> = {}): CorpusEntry {
  const hash = sha256("<html></html>");
  return {
    id: entryId("https://shop.test/p/1", "product"),
    url: "https://shop.test/p/1",
    category: "product",
    capturedAt: "2026-12-12T00:00:00.000Z",
    status: 200,
    finalUrl: "https://shop.test/p/1",
    contentHash: hash,
    bytes: 13,
    gold: {
      blocked: false,
      blockedDerivation: "rule: HTTP 200",
      labelledHash: hash,
      dataIntent: { needle: "Blue Widget Deluxe", expectSuccess: true, derivation: "JSON-LD Product.name" },
      extraction: { fields: { name: "Blue Widget Deluxe", price: "19.99" }, derivation: "JSON-LD Product" },
    },
    ...over,
  };
}

describe("validateManifest", () => {
  it("accepts a well-formed manifest", () => {
    const m = { ...emptyManifest(), entries: [entry()] };
    expect(validateManifest(m)).toEqual([]);
  });

  it("rejects stored page content, PII in labels, bad hashes, duplicates and inconsistent gold", () => {
    const bad = entry({ contentHash: "nothex" }) as CorpusEntry & { html?: string };
    bad.html = "<html>copied page</html>";
    bad.gold!.extraction!.fields.contact = "jane@corp.example";
    const blockedButData = entry({ id: "product-x-2", url: "https://shop.test/p/2" });
    blockedButData.gold!.blocked = true;
    const errs = validateManifest({ ...emptyManifest(), entries: [bad, blockedButData, entry({ id: "product-x-3" })] });
    const all = errs.join("\n");
    expect(all).toMatch(/page content must not be stored/);
    expect(all).toMatch(/contentHash must be sha256/);
    expect(all).toMatch(/e-mail address/);
    expect(all).toMatch(/blocked page cannot expect data success/);
    expect(all).toMatch(/duplicate url/);
  });

  it("requires the blind flag and a derivation for every label", () => {
    const e = entry();
    e.gold!.blockedDerivation = "";
    const errs = validateManifest({ ...emptyManifest(), blind: false, entries: [e] });
    expect(errs.join("\n")).toMatch(/blind must be true/);
    expect(errs.join("\n")).toMatch(/blockedDerivation is required/);
  });
});

describe("parseList", () => {
  it("reads url + category lines, comments and a default category", () => {
    const items = parseList("# c\nhttps://a.test/x product\nhttps://b.test/y  # trailing\n", "docs");
    expect(items).toEqual([
      { url: "https://a.test/x", category: "product" },
      { url: "https://b.test/y", category: "docs" },
    ]);
    expect(() => parseList("https://a.test/x\n")).toThrow(/no category/);
    expect(() => parseList("https://a.test/x shoes\n")).toThrow(/unknown category/);
  });

  it("keeps a URL fragment: # starts a comment only at line start or after whitespace", () => {
    const items = parseList("https://a.test/p.html# article\nhttps://a.test/q#fee article # note\n");
    expect(items).toEqual([
      { url: "https://a.test/p.html#", category: "article" },
      { url: "https://a.test/q#fee", category: "article" },
    ]);
  });
});

describe("value matching", () => {
  it("normalises whitespace, case, entities and price formatting", () => {
    expect(valuesMatch("$1,299.00", "1299")).toBe(true);
    expect(valuesMatch("Phaethon's Brood", "Phaethon&#039;s  brood")).toBe(true);
    expect(valuesMatch("19.99", "29.99")).toBe(false);
    expect(dataContains({ a: [{ headline: "Styling &lt;audio&gt; with CSS" }] }, "Styling <audio> with CSS")).toBe(true);
    expect(dataContains({ price: 19.99 }, "$19.99")).toBe(true);
  });
});

describe("label overrides", () => {
  it("records manual corrections in the derivation and drops data labels for blocked pages", () => {
    const g = applyOverride(
      { blocked: false, blockedDerivation: "rule: HTTP 200", dataIntent: { needle: "x y z w v u", expectSuccess: false, derivation: "h1" } },
      { blocked: true, blockKind: "captcha", note: "only a captcha prompt" },
    );
    expect(g.blocked).toBe(true);
    expect(g.blockedDerivation).toMatch(/^manual review .*only a captcha prompt/);
    expect(g.dataIntent).toBeUndefined();
  });
});
