import { describe, expect, it } from "vitest";
import { articleHtml, snap, S1, BOILER } from "./fixtures.test-util.js";
import { buildViewA, buildViewB, extractJsonLd, VIEW_MAX } from "./views.js";

describe("view A", () => {
  it("keeps structure, drops script/style and states status + final URL", () => {
    const v = buildViewA(snap("a", articleHtml(), { status: 200 }));
    expect(v).toContain("HTTP status: 200");
    expect(v).toContain("Final URL: https://example.test/a");
    expect(v).toContain("# Ferry Timetable Approved");
    expect(v).toContain(S1);
    expect(v).toContain("- Two new vessels ordered");
    expect(v).not.toContain("SHOULD_NOT_APPEAR");
    expect(v).not.toContain("color:red");
    expect(v).not.toContain("[chrome]");
  });
  it("prefers the rendered HTML when present", () => {
    const raw = snap("a", "<html><body><p>plain only</p></body></html>", {
      rendered: { finalUrl: "https://example.test/final", html: "<html><body><p>rendered only</p></body></html>" },
    });
    const v = buildViewA(raw);
    expect(v).toContain("rendered only");
    expect(v).not.toContain("plain only");
    expect(v).toContain("Final URL: https://example.test/final");
  });
  it("truncates to the limit", () => {
    const big = "<html><body>" + "<p>word </p>".repeat(10000) + "</body></html>";
    expect(buildViewA(snap("a", big)).length).toBeLessThanOrEqual(VIEW_MAX);
  });
});

describe("view B", () => {
  it("leads with title, description and JSON-LD values, tags chrome lines", () => {
    const v = buildViewB(snap("b", articleHtml(), { status: 404 }));
    expect(v).toContain("HTTP status: 404");
    expect(v).toContain("Title: Ferry Timetable Approved");
    expect(v).toContain("Description: Council approves a faster ferry timetable.");
    expect(v).toContain("Jo Marsh");
    expect(v).toContain("2026-03-04");
    expect(v).toContain(`[chrome] ${BOILER}`);
    expect(v).toContain("[chrome] Related stories sidebar");
    expect(v).toContain(S1);
    expect(v.split("\n").find((l) => l.includes(S1))).not.toMatch(/^\[chrome\]/);
    expect(v).not.toContain("SHOULD_NOT_APPEAR");
  });
  it("uses the plain HTML, not the rendered one", () => {
    const raw = snap("b", "<html><body><p>plain only</p></body></html>", {
      rendered: { finalUrl: "https://example.test/x", html: "<html><body><p>rendered only</p></body></html>" },
    });
    const v = buildViewB(raw);
    expect(v).toContain("plain only");
    expect(v).not.toContain("rendered only");
  });
  it("truncates to the limit", () => {
    const big = "<html><body>" + "<p>word </p>".repeat(10000) + "</body></html>";
    expect(buildViewB(snap("b", big)).length).toBeLessThanOrEqual(VIEW_MAX);
  });
});

describe("extractJsonLd", () => {
  it("flattens @graph and arrays and ignores bad JSON", () => {
    const html = `<script type="application/ld+json">{"@graph":[{"@type":"Product","name":"Kettle"},{"@type":"Org","name":"X"}]}</script>
<script type="application/ld+json">not json</script><script type="application/ld+json">[{"@type":"Thing","name":"Y"}]</script>`;
    const names = extractJsonLd(html).map((o) => o.name);
    expect(names).toEqual(["Kettle", "X", "Y"]);
  });
});
