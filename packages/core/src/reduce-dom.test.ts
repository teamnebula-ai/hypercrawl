import { describe, it, expect } from "vitest";
import { reduceDom } from "./reduce-dom.js";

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
