import { describe, it, expect } from "vitest";
import { detectFramework } from "./framework.js";

const NEXT_HTML = `<!DOCTYPE html>
<html>
<head><link rel="preload" href="/_next/static/chunks/main.js" as="script"></head>
<body>
<div id="__next"><h1>Products</h1></div>
<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"/","buildId":"abc"}</script>
<script>self.__next_f.push([1,"hello"])</script>
</body>
</html>`;

const NUXT_HTML = `<!DOCTYPE html>
<html>
<head><link rel="modulepreload" href="/_nuxt/entry.js"></head>
<body>
<div id="__nuxt"><p>Nuxt page</p></div>
<script>window.__NUXT__=(function(){return {data:[]}})()</script>
</body>
</html>`;

const APOLLO_HTML = `<!DOCTYPE html>
<html>
<body>
<div data-reactroot><span>Apollo app</span></div>
<script>window.__APOLLO_STATE__={"ROOT_QUERY":{}}</script>
<script src="/graphql/client.js"></script>
</body>
</html>`;

const STATIC_HTML = `<!DOCTYPE html>
<html>
<head><title>Plain page</title></head>
<body>
<h1>Just static HTML</h1>
<p>No framework here at all.</p>
</body>
</html>`;

describe("detectFramework", () => {
  it("detects a Next.js page with hydration and data-route hints", () => {
    const out = detectFramework(NEXT_HTML);
    expect(out.frameworks).toContain("nextjs");
    expect(out.signals).toContain("__NEXT_DATA__");
    expect(out.signals).toContain("/_next/static");
    expect(out.signals).toContain("self.__next_f");
    expect(out.dataHints).toContainEqual({ kind: "hydration", marker: "__NEXT_DATA__" });
    expect(out.dataHints).toContainEqual({ kind: "api", marker: "/_next/data/" });
  });

  it("detects a Nuxt page", () => {
    const out = detectFramework(NUXT_HTML);
    expect(out.frameworks).toContain("nuxt");
    expect(out.signals).toContain("window.__NUXT__");
    expect(out.signals).toContain("/_nuxt/");
    expect(out.dataHints).toContainEqual({ kind: "hydration", marker: "__NUXT__" });
  });

  it("detects an Apollo/GraphQL page (plus generic React)", () => {
    const out = detectFramework(APOLLO_HTML);
    expect(out.frameworks).toContain("apollo");
    expect(out.frameworks).toContain("react");
    expect(out.signals).toContain("window.__APOLLO_STATE__");
    expect(out.signals).toContain("/graphql");
    expect(out.signals).toContain("data-reactroot");
    expect(out.dataHints).toContainEqual({ kind: "hydration", marker: "__APOLLO_STATE__" });
    expect(out.dataHints).toContainEqual({ kind: "graphql", marker: "graphql" });
  });

  it("returns unknown with no data hints for plain static HTML", () => {
    const out = detectFramework(STATIC_HTML);
    expect(out.frameworks).toEqual(["unknown"]);
    expect(out.dataHints).toEqual([]);
    expect(out.signals).toEqual([]);
  });

  it("dedupes data hints when a marker appears multiple times", () => {
    const doubled = NEXT_HTML + `<script>self.__next_f.push([2])</script>`;
    const out = detectFramework(doubled);
    const hydrationHints = out.dataHints.filter((h) => h.marker === "__NEXT_DATA__");
    expect(hydrationHints).toHaveLength(1);
  });

  it("matches several frameworks on one page (nextjs + react + graphql)", () => {
    const combo = NEXT_HTML.replace(
      `<div id="__next">`,
      `<div id="__next" data-reactroot=""><script>window.__APOLLO_STATE__={}</script>`,
    );
    const out = detectFramework(combo);
    expect(out.frameworks).toContain("nextjs");
    expect(out.frameworks).toContain("react");
    expect(out.frameworks).toContain("apollo");
  });
});
