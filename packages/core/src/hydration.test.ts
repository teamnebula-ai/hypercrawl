import { describe, it, expect } from "vitest";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";

function find(records: EmbeddedDataRecord[], source: string): EmbeddedDataRecord | undefined {
  return records.find((r) => r.source === source);
}

describe("extractEmbeddedData", () => {
  it("returns [] for a page with no embedded JSON", () => {
    const html = "<html><body><h1>Just a page</h1><p>nothing structured here</p></body></html>";
    expect(extractEmbeddedData(html)).toEqual([]);
  });

  it("extracts __NEXT_DATA__ and round-trips nested values", () => {
    const html =
      '<html><body><div id="__next"></div>' +
      '<script id="__NEXT_DATA__" type="application/json">' +
      '{"props":{"pageProps":{"product":{"id":42,"name":"Widget"}}},"page":"/p/[id]"}' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__NEXT_DATA__");
    expect(rec).toBeDefined();
    const data = rec!.data as { props: { pageProps: { product: { id: number; name: string } } } };
    expect(data.props.pageProps.product.id).toBe(42);
    expect(data.props.pageProps.product.name).toBe("Widget");
  });

  it("extracts a single json-ld block", () => {
    const html =
      '<html><head><script type="application/ld+json">' +
      '{"@context":"https://schema.org","@type":"Product","name":"Shoe","offers":{"price":"99.00"}}' +
      "</script></head><body></body></html>";
    const records = extractEmbeddedData(html);
    const rec = find(records, "json-ld");
    expect(rec).toBeDefined();
    const data = rec!.data as { "@type": string; offers: { price: string } };
    expect(data["@type"]).toBe("Product");
    expect(data.offers.price).toBe("99.00");
  });

  it("extracts two json-ld blocks as two separate records", () => {
    const html =
      "<html><head>" +
      '<script type="application/ld+json">{"@type":"Organization","name":"Acme"}</script>' +
      '<script type="application/ld+json">{"@type":"WebSite","url":"https://acme.test"}</script>' +
      "</head><body></body></html>";
    const records = extractEmbeddedData(html);
    const jsonLd = records.filter((r) => r.source === "json-ld");
    expect(jsonLd).toHaveLength(2);
    expect((jsonLd[0]!.data as { name: string }).name).toBe("Acme");
    expect((jsonLd[1]!.data as { url: string }).url).toBe("https://acme.test");
  });

  it("extracts window.__APOLLO_STATE__ assignment with nested braces", () => {
    const html =
      "<html><body><script>" +
      'window.__APOLLO_STATE__ = {"ROOT_QUERY":{"user":{"id":"u1","prefs":{"dark":true}}}};' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__APOLLO_STATE__");
    expect(rec).toBeDefined();
    const data = rec!.data as { ROOT_QUERY: { user: { id: string; prefs: { dark: boolean } } } };
    expect(data.ROOT_QUERY.user.id).toBe("u1");
    expect(data.ROOT_QUERY.user.prefs.dark).toBe(true);
  });

  it("extracts a __remixContext assignment", () => {
    const html =
      "<html><body><script>" +
      '__remixContext = {"state":{"loaderData":{"routes/index":{"title":"Home"}}}};' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__remixContext");
    expect(rec).toBeDefined();
    const data = rec!.data as { state: { loaderData: Record<string, { title: string }> } };
    expect(data.state.loaderData["routes/index"]!.title).toBe("Home");
  });

  it("extracts a statically-parseable window.__NUXT__ object literal", () => {
    const html =
      "<html><body><script>" +
      'window.__NUXT__ = {"data":[{"slug":"hello"}],"state":{"count":3}};' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__NUXT__");
    expect(rec).toBeDefined();
    const data = rec!.data as { data: { slug: string }[]; state: { count: number } };
    expect(data.data[0]!.slug).toBe("hello");
    expect(data.state.count).toBe(3);
  });

  it("skips a non-statically-parseable window.__NUXT__ IIFE", () => {
    const html =
      "<html><body><script>" +
      "window.__NUXT__=(function(a,b){return {data:[a]}}(1,2));" +
      "</script></body></html>";
    expect(find(extractEmbeddedData(html), "__NUXT__")).toBeUndefined();
  });

  it("collects RSC chunks from self.__next_f.push calls", () => {
    const html =
      "<html><body>" +
      '<script>self.__next_f=self.__next_f||[]</script>' +
      '<script>self.__next_f.push([1,"1:[\\"$\\",\\"div\\",null,{}]\\n"])</script>' +
      '<script>self.__next_f.push([1,"2:{\\"name\\":\\"Bob\\"}\\n"])</script>' +
      "</body></html>";
    const rec = find(extractEmbeddedData(html), "rsc");
    expect(rec).toBeDefined();
    const chunks = rec!.data as string[];
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain('"$"');
    expect(chunks[1]).toContain('"name":"Bob"');
  });

  it("captures generic inline application/json scripts not already covered", () => {
    const html =
      "<html><body>" +
      '<script type="application/json" id="config">{"feature":{"flag":true}}</script>' +
      "</body></html>";
    const rec = find(extractEmbeddedData(html), "inline-json");
    expect(rec).toBeDefined();
    const data = rec!.data as { feature: { flag: boolean } };
    expect(data.feature.flag).toBe(true);
  });

  it("does not double-capture __NEXT_DATA__ as inline-json", () => {
    const html =
      '<html><body><script id="__NEXT_DATA__" type="application/json">{"page":"/"}</script></body></html>';
    const records = extractEmbeddedData(html);
    expect(records.filter((r) => r.source === "__NEXT_DATA__")).toHaveLength(1);
    expect(records.filter((r) => r.source === "inline-json")).toHaveLength(0);
  });

  it("never throws on malformed JSON and skips it", () => {
    const html =
      "<html><body>" +
      '<script id="__NEXT_DATA__" type="application/json">{not valid json}</script>' +
      '<script type="application/ld+json">{"@type":"Product"</script>' +
      "<script>window.__APOLLO_STATE__ = {oops;</script>" +
      "</body></html>";
    expect(() => extractEmbeddedData(html)).not.toThrow();
    expect(extractEmbeddedData(html)).toEqual([]);
  });

  it("recovers multiple distinct sources from one realistic page", () => {
    const html =
      "<html><head>" +
      '<script type="application/ld+json">{"@type":"Product","name":"P"}</script>' +
      "</head><body>" +
      '<script id="__NEXT_DATA__" type="application/json">{"props":{"x":1}}</script>' +
      '<script>window.__APOLLO_STATE__ = {"a":1};</script>' +
      "</body></html>";
    const records = extractEmbeddedData(html);
    const sources = records.map((r) => r.source).sort();
    expect(sources).toEqual(["__APOLLO_STATE__", "__NEXT_DATA__", "json-ld"]);
  });
});
