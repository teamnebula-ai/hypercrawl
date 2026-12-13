import { describe, it, expect } from "vitest";
import * as cheerio from "cheerio";
import type { Element } from "domhandler";
import {
  djb2,
  computeFingerprint,
  fingerprintString,
  parseFingerprint,
  scoreCandidate,
  healSelector,
  baseTagOf,
} from "./heal.js";
import { resolveSelector } from "./selector.js";

describe("djb2", () => {
  it("returns a stable known 8-hex digest", () => {
    expect(djb2("hello")).toBe("0f923099");
    expect(djb2("Save")).toBe("7c8c3f34");
  });
  it("always returns 8 hex chars", () => {
    expect(djb2("")).toMatch(/^[0-9a-f]{8}$/);
    expect(djb2("a much longer string for hashing")).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("computeFingerprint", () => {
  it("captures tagPath, textHash, landmark, and position", () => {
    const $ = cheerio.load(
      `<main><ul><li><a>$19.99</a></li><li><a>$29.99</a></li></ul></main>`,
    );
    const el = $("a").eq(1)[0] as Element;
    const fp = computeFingerprint($, el);
    // cheerio auto-wraps fragments in <html><body>; tagPath is the element plus
    // up to 4 ancestors (root-first), so <body> is the 5th step here.
    expect(fp.tagPath).toBe("body/main/ul/li/a");
    expect(fp.textHash).toBe(djb2("$29.99"));
    expect(fp.landmark).toBe("main");
    expect(fp.position).toBe(0); // single <a> child of its <li>
  });

  it("uses '00000000' textHash for empty text", () => {
    const $ = cheerio.load(`<div><span></span></div>`);
    const el = $("span")[0] as Element;
    expect(computeFingerprint($, el).textHash).toBe("00000000");
  });

  it("resolves landmark via ARIA role mapping", () => {
    const $ = cheerio.load(`<div role="navigation"><a>Home</a></div>`);
    const el = $("a")[0] as Element;
    expect(computeFingerprint($, el).landmark).toBe("nav");
  });

  it("reports 'none' when no landmark ancestor exists", () => {
    const $ = cheerio.load(`<div><p><b>hi</b></p></div>`);
    const el = $("b")[0] as Element;
    expect(computeFingerprint($, el).landmark).toBe("none");
  });

  it("position counts same-tag siblings only", () => {
    const $ = cheerio.load(`<ul><li>a</li><li>b</li><li>c</li></ul>`);
    const el = $("li").eq(2)[0] as Element;
    expect(computeFingerprint($, el).position).toBe(2);
  });
});

describe("fingerprintString / parseFingerprint", () => {
  it("round-trips a fingerprint", () => {
    const fp = { tagPath: "div/ul/li/a", textHash: "0f923099", landmark: "nav", position: 3 };
    const s = fingerprintString(fp);
    expect(s).toBe("div/ul/li/a>0f923099>nav>3");
    expect(parseFingerprint(s)).toEqual(fp);
  });
});

describe("scoreCandidate", () => {
  it("scores an exact structural match near 1", () => {
    const $ = cheerio.load(`<main><ul><li><a>$29.99</a></li></ul></main>`);
    const el = $("a")[0] as Element;
    const fp = computeFingerprint($, el);
    expect(scoreCandidate($, el, fp)).toBeCloseTo(1, 5);
  });

  it("does not credit textHash when stored hash is the empty sentinel", () => {
    const $ = cheerio.load(`<main><a>anything</a></main>`);
    const el = $("a")[0] as Element;
    const fp = { tagPath: "main/a", textHash: "00000000", landmark: "main", position: 0 };
    // tagPath 0.30 + landmark 0.15 + position 0.20 = 0.65 (no 0.35 textHash credit)
    expect(scoreCandidate($, el, fp)).toBeCloseTo(0.65, 5);
  });
});

describe("healSelector", () => {
  it("recovers via fingerprint when the primary selector is gone", () => {
    // stored fingerprint was captured when the price lived at main/div/span.price
    const original = cheerio.load(
      `<main><div><span class="price">$19.99</span></div></main>`,
    );
    const oel = original("span")[0] as Element;
    const stored = fingerprintString(computeFingerprint(original, oel));

    // site redesign: class renamed, but the structure + text are unchanged
    const $ = cheerio.load(
      `<main><div><span class="cost" id="amt">$19.99</span></div></main>`,
    );
    const r = healSelector($, {
      primary: { selector: "span.price" },
      fingerprint: stored,
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("by_fingerprint");
    expect(r!.selector).toBe("#amt");
    // structure + text + landmark + position all agree: a confident recovery
    expect(r!.confidence).toBeGreaterThanOrEqual(0.7);
    expect(r!.confidence).toBeLessThanOrEqual(0.95);
  });

  it("recovers a button by visible text", () => {
    const $ = cheerio.load(
      `<form><button class="x">Cancel</button><button class="y">Save changes</button></form>`,
    );
    const r = healSelector($, {
      primary: { selector: "button.submit" },
      textHint: "Save Changes",
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("text_match");
    expect(r!.confidence).toBe(0.8);
    expect($(r!.selector).text()).toContain("Save changes");
  });

  it("recovers by aria-label fuzzy match", () => {
    const $ = cheerio.load(
      `<nav><a aria-label="Close dialog">x</a><a aria-label="Open user menu">m</a></nav>`,
    );
    const r = healSelector($, {
      primary: { selector: "a.menu" },
      ariaHint: "user menu",
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("aria_fuzzy");
    expect(r!.confidence).toBe(0.85);
    expect($(r!.selector).attr("aria-label")).toContain("user menu");
  });

  it("falls back to sibling_proximity when only a base tag is known", () => {
    const $ = cheerio.load(`<ul><li>a</li><li>b</li></ul>`);
    const r = healSelector($, { primary: { selector: "li.item" } });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("sibling_proximity");
    expect(r!.confidence).toBe(0.4);
  });

  it("returns null when nothing matches and the base tag is '*'", () => {
    const $ = cheerio.load(`<div>nothing useful here</div>`);
    const r = healSelector($, {
      primary: { selector: "#missing" },
      textHint: "not present",
      ariaHint: "also missing",
    });
    expect(r).toBeNull();
  });

  it("does not crash on Tailwind-style class tokens with ':' or '/'", () => {
    // A recovered element whose only classes are Tailwind utilities. Building a
    // class selector verbatim (`button.md:flex...`) makes cheerio throw
    // "Unknown pseudo-class :flex", which previously propagated out of heal and
    // crashed the whole cascade. The unselectable tokens must be dropped, never
    // baked into the returned selector (resolveSelector would throw on them too).
    const $ = cheerio.load(
      `<form><button class="md:flex w-1/2 hover:bg-blue">Save changes</button></form>`,
    );
    const r = healSelector($, {
      primary: { selector: "button.submit" },
      textHint: "Save changes",
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("text_match");
    // The selector must be valid — usable by resolveSelector without throwing.
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).text()).toContain("Save changes");
    // No raw Tailwind ':' / unescaped '/' leaked into the stored selector.
    expect(r!.selector).not.toMatch(/[:/]/);
  });

  it("escapes a double quote in an aria-label so the healed selector is valid", () => {
    // The recovered element's aria-label contains a `"`. Interpolating it raw
    // into `[aria-label="..."]` terminates the attribute string early, so cheerio
    // throws "Attribute selector didn't terminate" — which would crash
    // resolveSelector at replay (no try/catch there) if such a selector were ever
    // promoted into a template. The value must be escaped so the selector is
    // well-formed and still matches the element.
    const $ = cheerio.load(
      `<nav><a aria-label='Search "all" products'>find</a></nav>`,
    );
    const r = healSelector($, {
      primary: { selector: "a.search" },
      ariaHint: "search",
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("aria_fuzzy");
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).attr("aria-label")).toBe('Search "all" products');
  });

  it("escapes a double quote in a data-testid value", () => {
    // Same hazard on the data-testid hook (preferred over a class selector).
    const $ = cheerio.load(
      `<div><button data-testid='buy-"deluxe"'>Buy now</button></div>`,
    );
    const r = healSelector($, {
      primary: { selector: "button.buy" },
      textHint: "Buy now",
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("text_match");
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).text()).toContain("Buy now");
    expect($(r!.selector).attr("data-testid")).toBe('buy-"deluxe"');
  });

  it("does not crash building a class selector for a namespaced/colon tag", () => {
    // The recovered element is a custom/namespaced element whose tag name itself
    // contains a ':' (e.g. `<my:widget>`), carrying only a class hook. With a
    // class-only primary selector the base tag is '*', so this element is a
    // candidate, and the fingerprint route selects it (highest score). buildSelector
    // then forms `my:widget.card`, which cheerio reads as `my` + pseudo-class
    // `:widget` and THROWS "Unknown pseudo-class :widget" at the `$(sel).length`
    // uniqueness check — propagating out and crashing the whole heal cascade. The
    // build must survive (fall back to the bare tag) rather than blow up.
    const $ = cheerio.load(
      `<section><my:widget class="card">Featured deal</my:widget></section>`,
    );
    const target = $("section").children().get(0) as Element;
    const fp = fingerprintString(computeFingerprint($, target));
    let r: ReturnType<typeof healSelector>;
    expect(() => {
      r = healSelector($, { primary: { selector: ".card" }, fingerprint: fp });
    }).not.toThrow();
    expect(r!).not.toBeNull();
    expect(r!.strategy).toBe("by_fingerprint");
    // The healed selector is now replay-safe: resolveSelector consumes it
    // without throwing, so a promoted-then-replayed colon-tag selector can't
    // crash the extract path. (It now also actually matches — see the
    // "escapes a namespaced/colon tag" test below.)
    expect(() =>
      resolveSelector($, {
        primary: { method: "by_context", selector: r!.selector, confidence: r!.confidence },
        fallbacks: [],
      }),
    ).not.toThrow();
  });

  it("escapes a colon in an id (JSF/PrimeFaces) so the healed selector matches at replay", () => {
    // JSF/PrimeFaces portals (OregonBuys, Cal eProcure — real crawl targets) emit
    // element ids with ':' as the naming-container separator, e.g.
    // `id="form:results:0:link"`. buildSelector's #id branch is the FIRST and
    // highest-priority branch and returned `#${id}` raw — so `#form:results:0:link`,
    // which css-select reads as the pseudo-class `:results` and THROWS on. The id
    // branch isn't uniqueness-checked, so the malformed selector is returned and
    // promoted; resolveSelector then throws at replay → the heal silently never
    // matches. The id must be CSS-escaped so the selector is valid AND resolves.
    const $ = cheerio.load(
      `<form><a id="form:results:0:link" class="x">View detail</a></form>`,
    );
    const r = healSelector($, {
      primary: { selector: "a.detail" },
      textHint: "View detail",
    });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("text_match");
    expect(r!.selector).toBe("#form\\:results\\:0\\:link");
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).length).toBe(1);
    expect($(r!.selector).text()).toContain("View detail");
  });

  it("escapes a leading-digit id so the healed selector is valid CSS", () => {
    // Auto-generated numeric ids (`id="42"`) are invalid as a bare `#42` selector
    // (a CSS identifier can't start with a digit). The escaper must emit the
    // hex-escape form (`#\34 2`) so the selector parses and matches.
    const $ = cheerio.load(`<ul><li id="42">item</li></ul>`);
    const r = healSelector($, {
      primary: { selector: "li.row" },
      textHint: "item",
    });
    expect(r).not.toBeNull();
    expect(r!.selector).toBe("#\\34 2");
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).length).toBe(1);
    expect($(r!.selector).text()).toContain("item");
  });

  it("escapes a namespaced/colon tag so the healed class selector matches at replay", () => {
    // Companion to the no-crash colon-tag test above: with the tag name CSS-escaped
    // (`my\:widget.card`) the class selector is not just crash-safe but actually
    // resolves back to the element, so a promoted heal genuinely recovers it.
    const $ = cheerio.load(
      `<section><my:widget class="card">Featured deal</my:widget></section>`,
    );
    const target = $("section").children().get(0) as Element;
    const fp = fingerprintString(computeFingerprint($, target));
    const r = healSelector($, { primary: { selector: ".card" }, fingerprint: fp });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("by_fingerprint");
    expect(r!.selector).toBe("my\\:widget.card");
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).length).toBe(1);
    expect($(r!.selector).text()).toContain("Featured deal");
  });

  it("text_match returns the innermost element, not an enclosing ancestor", () => {
    // The stored selector was id-based (`#gone`), so baseTagOf yields '*' and EVERY
    // element is a candidate — including the document root and structural wrappers,
    // which come BEFORE the real target in document order. $(html).text() contains
    // the hint, so a naive first-match-wins would heal to buildSelector(<html>) =
    // "html" (no id/class/data hook), a useless whole-document selector that "matches"
    // by aggregating all text. The cascade must return the SPECIFIC element bearing
    // the text instead.
    const $ = cheerio.load(
      `<body><header>Top</header><main><article><h2 id="buy">Buy now</h2><p>x</p></article></main></body>`,
    );
    const r = healSelector($, { primary: { selector: "#gone" }, textHint: "Buy now" });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("text_match");
    // Innermost match is the <h2>, recovered by its id — NOT "html"/"body".
    expect(r!.selector).toBe("#buy");
    expect($(r!.selector).length).toBe(1);
    expect($(r!.selector).text().trim()).toBe("Buy now");
  });

  it("aria_fuzzy returns the innermost labelled element, not an enclosing one", () => {
    // Same '*'-baseTag hazard for aria-label: a wrapper carrying a matching label
    // appears before the real control in document order. The cascade must pick the
    // innermost (most specific) match, not the outer container.
    const $ = cheerio.load(
      `<div aria-label="user menu region"><nav><a id="um" aria-label="Open user menu">m</a></nav></div>`,
    );
    const r = healSelector($, { primary: { selector: "#gone" }, ariaHint: "user menu" });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("aria_fuzzy");
    expect(r!.selector).toBe("#um");
    expect($(r!.selector).attr("aria-label")).toBe("Open user menu");
  });

  it("keeps only the CSS-safe class tokens when building a class selector", () => {
    // Mixed classes: a semantic hook ('price') plus Tailwind noise. The safe
    // token is usable and unique, so it should be preferred over the bare tag.
    const $ = cheerio.load(
      `<main><span class="text-2xl md:block price">$19.99</span><span class="text-2xl md:block">other</span></main>`,
    );
    const r = healSelector($, {
      primary: { selector: "span.cost" },
      textHint: "$19.99",
    });
    expect(r).not.toBeNull();
    expect(() => $(r!.selector)).not.toThrow();
    expect($(r!.selector).text()).toContain("$19.99");
  });
});

describe("baseTagOf (selector subject)", () => {
  it("uses the LAST compound, not the first", () => {
    expect(baseTagOf("div.card > span.price")).toBe("span");
    expect(baseTagOf("main article h2.title")).toBe("h2");
    expect(baseTagOf("ul li + li")).toBe("li");
    expect(baseTagOf("li.item")).toBe("li");
  });
  it("returns * when the subject has no tag", () => {
    expect(baseTagOf("div.card > .price")).toBe("*");
    expect(baseTagOf("#id")).toBe("*");
    expect(baseTagOf('div [data-x="a > b"]')).toBe("*");
  });
  it("ignores combinator characters inside attribute values and pseudo args", () => {
    expect(baseTagOf('a[title="x > y"]')).toBe("a");
    expect(baseTagOf("section:not(.a > .b) p")).toBe("p");
  });
  it("requires selector-list subjects to agree", () => {
    expect(baseTagOf("div > span.a, p span.b")).toBe("span");
    expect(baseTagOf("span.a, p.b")).toBe("*");
  });
  it("heals a compound selector against the subject tag", () => {
    const $ = cheerio.load(
      `<div class="card"><h2>Widget</h2><span class="cost">$5</span></div>`,
    );
    const r = healSelector($, { primary: { selector: "div.card > span.price" }, textHint: "$5" });
    expect(r).not.toBeNull();
    expect(r!.strategy).toBe("text_match");
    expect($(r!.selector).length).toBe(1);
    expect($(r!.selector).text()).toBe("$5");
  });
});

describe("heal confidence and uniqueness", () => {
  it("caps fingerprint confidence when the structure is ambiguous", () => {
    const original = cheerio.load(`<main><ul><li>a</li><li>b</li></ul></main>`);
    const fp = fingerprintString(computeFingerprint(original, original("li")[0] as Element));
    // Text changed on both items: only structure is left, and two items tie.
    const $ = cheerio.load(`<main><ul><li>x</li><li>y</li></ul></main>`);
    const r = healSelector($, { primary: { selector: "li.item" }, fingerprint: fp });
    expect(r).not.toBeNull();
    expect(r!.confidence).toBeLessThan(0.7);
  });
  it("marks a text hint that appears in several separate elements as ambiguous", () => {
    const $ = cheerio.load(`<div><span>Sale</span><span>Sale</span></div>`);
    const r = healSelector($, { primary: { selector: "span.badge" }, textHint: "Sale" });
    expect(r!.strategy).toBe("text_match");
    expect(r!.confidence).toBeLessThan(0.7);
  });
  it("prefers an exact text match over a containing one", () => {
    const $ = cheerio.load(`<div><p>Price: $5 off today</p><p>$5</p></div>`);
    const r = healSelector($, { primary: { selector: "p.price" }, textHint: "$5" });
    expect(r!.confidence).toBe(0.8);
    expect($(r!.selector).text()).toBe("$5");
  });
  it("emits a selector that matches exactly one element when classes repeat", () => {
    const html = `<main><div class="row"><span class="v">1</span></div><div class="row"><span class="v">22</span></div></main>`;
    const original = cheerio.load(html.replace(/class="v"/g, 'class="val"'));
    const fp = fingerprintString(computeFingerprint(original, original("span")[1] as Element));
    const $ = cheerio.load(html);
    const r = healSelector($, { primary: { selector: "span.val" }, fingerprint: fp });
    expect(r).not.toBeNull();
    expect($(r!.selector).length).toBe(1);
    expect($(r!.selector).text()).toBe("22");
  });
});

describe("superseded values (sale redesigns)", () => {
  const original = `<main><section><h1>Sweater</h1><span class="price">$120.00</span></section></main>`;
  const fpOf = (html: string, sel: string) => {
    const $ = cheerio.load(html);
    return fingerprintString(computeFingerprint($, $(sel)[0] as Element));
  };
  const fp = fpOf(original, "span.price");
  const heal = (html: string) => healSelector(cheerio.load(html), { primary: { selector: "span.price" }, fingerprint: fp });

  it("heals to the current price when the stored price is now struck through", () => {
    const html = `<main><section><h1>Sweater</h1><span class="was-price">$120.00</span><span class="sale-price">$84.00</span></section></main>`;
    const r = heal(html);
    expect(r?.selector).toBe("span.sale-price");
    expect(r!.confidence).toBeGreaterThanOrEqual(0.7);
  });

  it("recognises <del>, line-through styles and compare-at classes as previous values", () => {
    for (const was of [
      `<span style="text-decoration: line-through">$120.00</span>`,
      `<span class="price-item price-item--compare">$120.00</span>`,
      `<del><span>$120.00</span></del>`,
    ]) {
      const r = heal(`<main><section><h1>Sweater</h1>${was}<span class="now">$84.00</span></section></main>`);
      expect(r?.selector).toBe("span.now");
    }
  });

  it("stays below the extract floor when no single current value exists", () => {
    const soldOut = `<main><section><h1>Sweater</h1><span class="was">$120.00</span><span class="badge">Sold out</span></section></main>`;
    expect(heal(soldOut)!.confidence).toBeLessThan(0.7);
    const twoPrices = `<main><section><h1>Sweater</h1><span class="was">$120.00</span><span class="a">$84.00</span><span class="b">$94.00</span></section></main>`;
    expect(heal(twoPrices)!.confidence).toBeLessThan(0.7);
  });

  it("keeps the text match when the stored value is not marked as superseded", () => {
    const html = `<main><section><h1>Sweater</h1><span class="cost">$120.00</span><span class="member">Members $96.00</span></section></main>`;
    const r = heal(html);
    expect(r?.selector).toBe("span.cost");
    expect(r!.confidence).toBeGreaterThanOrEqual(0.7);
  });

  it("does not redirect a field that was recorded on a <del> element itself", () => {
    const orig = `<main><section><del class="was">$120.00</del><span>$84.00</span></section></main>`;
    const delFp = fpOf(orig, "del.was");
    const r = healSelector(cheerio.load(`<main><section><del class="old">$120.00</del><span>$80.00</span></section></main>`), {
      primary: { selector: "del.was" },
      fingerprint: delFp,
    });
    expect(r?.selector).toBe("del.old");
  });
});
