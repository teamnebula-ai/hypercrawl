import { describe, expect, it } from "vitest";
import { articleHtml, snap, BLOCK_HTML, S1, S2, S3, BOILER } from "./fixtures.test-util.js";
import { jsonLdMatches, mainTextLength, norm, verifyLabel, type RawLabel } from "./verify.js";

const base: RawLabel = { blocked: false, hasMainContent: true, key: [], boilerplate: null, needle: null, expectSuccess: false, fields: {} };

describe("norm", () => {
  it("collapses whitespace, case and typographic quotes/dashes", () => {
    expect(norm("  Hello  “World” –  X ")).toBe(norm('hello "world" - x'));
  });
});

describe("mainTextLength", () => {
  it("excludes nav/header/footer/aside", () => {
    const n = mainTextLength(snap("a", articleHtml()));
    expect(n).toBeGreaterThan(400);
    expect(n).toBeLessThan(norm(articleHtml()).length);
    expect(mainTextLength(snap("b", BLOCK_HTML))).toBeLessThan(400);
  });
});

describe("verifyLabel", () => {
  const raw = snap("a", articleHtml());
  it("keeps verbatim key sentences (whitespace/case insensitive) and drops invented ones", () => {
    const v = verifyLabel(raw, { ...base, key: [S1, "  " + S2.toUpperCase().replace(/ /g, "  "), "Invented sentence that is nowhere on the page at all."], boilerplate: BOILER, needle: "Ferry Timetable Approved", expectSuccess: true });
    expect(v.key).toEqual([S1, S2.toUpperCase().replace(/ /g, "  ").trim()]);
    expect(v.boilerplate).toBe(BOILER);
    expect(v.needle).toBe("Ferry Timetable Approved");
  });
  it("drops an unverifiable boilerplate and needle", () => {
    const v = verifyLabel(raw, { ...base, boilerplate: "Not on page", needle: "Nope nope" });
    expect(v.boilerplate).toBeNull();
    expect(v.needle).toBeNull();
  });
  it("blocked=false needs >= 400 chars of main text; blocked=true needs lack of main content", () => {
    expect(verifyLabel(raw, { ...base, blocked: false }).blockConsistent).toBe(true);
    expect(verifyLabel(raw, { ...base, blocked: true }).blockConsistent).toBe(false);
    const b = snap("b", BLOCK_HTML, { status: 403 });
    expect(verifyLabel(b, { ...base, blocked: true }).blockConsistent).toBe(true);
    expect(verifyLabel(b, { ...base, blocked: false }).blockConsistent).toBe(false);
  });
  it("drops fields not on the page and fields contradicting JSON-LD", () => {
    const v = verifyLabel(raw, { ...base, fields: { author: "Jo Marsh", title: "Ferry Timetable Approved", date: "2026-03-04", price: "9.99" } });
    expect(v.fields).toEqual({ author: "Jo Marsh", title: "Ferry Timetable Approved", date: "2026-03-04" });
    const mismatch = verifyLabel(raw, { ...base, fields: { author: "Peter Pan" } });
    expect(mismatch.fields).toEqual({});
  });
  it("drops a field whose value is on the page but contradicts the JSON-LD property", () => {
    const html = articleHtml("<p>Editor: Sam Lee</p>");
    const v = verifyLabel(snap("c", html), { ...base, fields: { author: "Sam Lee" } });
    expect(v.fields).toEqual({});
  });
});

describe("jsonLdMatches", () => {
  const ld = [{ "@type": "Product", name: "Kettle", offers: { "@type": "Offer", price: "24.50", priceCurrency: "GBP" } }];
  it("returns undefined when the property is absent, bool when present", () => {
    expect(jsonLdMatches(ld, "color", "red")).toBeUndefined();
    expect(jsonLdMatches(ld, "name", "Kettle")).toBe(true);
    expect(jsonLdMatches(ld, "name", "Teapot")).toBe(false);
  });
  it("compares prices numerically", () => {
    expect(jsonLdMatches(ld, "price", "£24.5")).toBe(true);
    expect(jsonLdMatches(ld, "price", "$30.00")).toBe(false);
  });
});
