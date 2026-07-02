import { describe, it, expect } from "vitest";
import { reduceDom, structuralDigest } from "./reduce-dom.js";

describe("reduceDom", () => {
  it("emits tag + id/class/data attributes for structural elements", () => {
    const out = reduceDom(`<main><h3 class="title" data-testid="t">Hello</h3><a href="/x">link</a></main>`);
    expect(out).toContain("h3");
    expect(out).toContain("title");
    expect(out).toContain("data-testid");
    expect(out).toContain("Hello");
  });
  it("drops script/style noise", () => {
    const out = reduceDom(`<body><script>evil()</script><p>keep</p></body>`);
    expect(out).toContain("keep");
    expect(out).not.toContain("evil");
  });
  it("caps output length at maxChars", () => {
    const big = "<div>" + "<p class='r'>row</p>".repeat(5000) + "</div>";
    expect(reduceDom(big, 1000).length).toBeLessThanOrEqual(1000);
  });
  it("skips an over-budget element instead of aborting the whole reduction", () => {
    // One mid-page element whose line exceeds the remaining budget must NOT
    // drop every later element — small ones that still fit should survive.
    const longAttr = "a".repeat(80);
    const html =
      `<body>` +
      `<p>FIRST</p>` +
      `<div class="${longAttr}" data-x="${longAttr}">BIGELEMENT</div>` +
      `<p>LASTONE</p>` +
      `</body>`;
    const out = reduceDom(html, 100);
    expect(out).toContain("FIRST"); // small element before the big one
    expect(out).toContain("LASTONE"); // small element AFTER the big one (was lost)
    expect(out).not.toContain("BIGELEMENT"); // the big one genuinely didn't fit
    expect(out.length).toBeLessThanOrEqual(100);
  });
});

describe("structuralDigest", () => {
  it("preserves nesting via indentation by structural depth", () => {
    const out = structuralDigest(
      `<main><section><ul><li class="item">A</li><li class="item">B</li></ul></section></main>`,
    );
    const lineOf = (frag: string) => out.split("\n").find((l) => l.includes(frag)) ?? "";
    const indent = (l: string) => l.length - l.trimStart().length;
    const main = lineOf("<main>");
    const section = lineOf("<section>");
    const ul = lineOf("<ul>");
    const li = lineOf("<li");
    // main is top-level (no indent); each deeper structural level indents more.
    expect(indent(main)).toBe(0);
    expect(indent(section)).toBeGreaterThan(indent(main));
    expect(indent(ul)).toBeGreaterThan(indent(section));
    expect(indent(li)).toBeGreaterThan(indent(ul));
  });

  it("collapses N similar siblings to a representative + ×N marker", () => {
    const html = `<ul>${'<li class="card">item</li>'.repeat(5)}</ul>`;
    const out = structuralDigest(html);
    // Exactly one representative <li> line, not five.
    expect((out.match(/<li/g) ?? []).length).toBe(1);
    expect(out).toContain("card");
    expect(out).toContain("(×5 similar)");
  });

  it("does not collapse a run shorter than the threshold", () => {
    const out = structuralDigest(`<ul><li>one</li><li>two</li></ul>`);
    expect((out.match(/<li/g) ?? []).length).toBe(2);
    expect(out).not.toContain("similar");
  });

  it("surfaces landmarks, headings, and kept data-* attributes", () => {
    const out = structuralDigest(
      `<header><h1>Title</h1></header><main><h2 class="sub" data-id="q">Sub</h2><p>body</p></main><footer>foot</footer>`,
    );
    expect(out).toContain("<header>");
    expect(out).toContain("<h1>Title");
    expect(out).toContain("<main>");
    expect(out).toContain("<h2");
    expect(out).toContain("Sub");
    expect(out).toContain("data-id=\"q\"");
    expect(out).toContain("<footer>");
  });

  it("respects maxChars and keeps early top-level regions over deep ones", () => {
    // Distinct class per section (so nothing collapses) → many nested lines.
    let html = "<main>";
    for (let i = 0; i < 60; i++) {
      html += `<section class="c${i}"><ul><li class="x${i}">deep row ${i}</li></ul></section>`;
    }
    html += "</main>";
    const out = structuralDigest(html, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    // The shallow top-level <main> survives while the deepest <li> rows are cut.
    expect(out).toContain("<main>");
    expect(out).not.toContain("deep row 59");
  });

  it("does not throw on empty or malformed HTML", () => {
    expect(() => structuralDigest("")).not.toThrow();
    expect(structuralDigest("")).toBe("");
    expect(() => structuralDigest("<div><p>hi<span>oops")).not.toThrow();
  });
});
