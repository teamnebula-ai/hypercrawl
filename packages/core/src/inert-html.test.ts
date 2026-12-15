/**
 * inertHtml (static snapshots, Phase 8 C6) review fix: <embed> is a void element, so stripping
 * it must not swallow the content after it; frames and objects go up to their own closing tag.
 */
import { describe, expect, it } from "vitest";
import { inertHtml } from "./browser.js";

describe("inertHtml keeps the content around embedded elements", () => {
  it("a void <embed> keeps the paragraphs after it (reviewer repro)", () => {
    const out = inertHtml(`<html><body><h1>Video</h1><embed src="/clip.mp4" type="video/mp4"><p>Transcript paragraph one.</p><p>Paragraph two.</p></body></html>`);
    expect(out).not.toContain("<embed");
    expect(out).toContain("<p>Transcript paragraph one.</p><p>Paragraph two.</p>");
  });

  it("a void <embed> before a self-closed <img/> keeps the text between them (reviewer repro)", () => {
    const out = inertHtml(`<html><body><embed src="/x.swf"><p>Body text</p><img src="a.png"/><p>after img</p></body></html>`);
    expect(out).not.toContain("<embed");
    expect(out).toContain("<p>Body text</p>");
    expect(out).toContain("<p>after img</p>");
  });

  it("a self-closed <embed/> is removed and the rest kept", () => {
    expect(inertHtml(`<p>a</p><embed src="/x"/><p>b</p>`)).toBe("<p>a</p><p>b</p>");
  });

  it("an <iframe> and an <object> are removed with their fallback content, the rest kept", () => {
    const out = inertHtml(`<p>a</p><iframe src="/f"><p>no frames</p></iframe><p>b</p><object data="/o"><embed src="/e"><p>fallback</p></object><p>c</p>`);
    expect(out).toBe("<p>a</p><p>b</p><p>c</p>");
  });

  it("an unclosed <iframe> does not swallow the content after it", () => {
    const out = inertHtml(`<p>a</p><iframe src="/f"><p>b</p>`);
    expect(out).not.toContain("<iframe");
    expect(out).toContain("<p>b</p>");
  });
});
