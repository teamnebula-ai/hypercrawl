import { describe, it, expect } from "vitest";
import {
  extractEmbeddedData,
  decodeRscChunks,
  normalizeApolloState,
  type EmbeddedDataRecord,
  type RscRow,
} from "./hydration.js";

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

  it("decodes HTML entities a CMS left inside json-ld string values", () => {
    const html =
      '<html><head><script type="application/ld+json">' +
      '{"@type":"BlogPosting","headline":"Styling &lt;audio&gt; and &lt;video&gt; | Site",' +
      '"name":"Phaethon&#039;s Brood &amp; more","author":{"name":"Caf&eacute; &#x263A;"},' +
      '"keywords":["fish &amp; chips"],"description":"Fish & Chips, AT&T and 5 &lt 6","position":3}' +
      "</script></head><body></body></html>";
    const rec = find(extractEmbeddedData(html), "json-ld");
    const data = rec!.data as Record<string, unknown>;
    expect(data.headline).toBe("Styling <audio> and <video> | Site");
    expect(data.name).toBe("Phaethon's Brood & more");
    expect((data.author as { name: string }).name).toBe("Café \u263A");
    expect(data.keywords).toEqual(["fish & chips"]);
    // No complete entity: left exactly as written.
    expect(data.description).toBe("Fish & Chips, AT&T and 5 &lt 6");
    expect(data.position).toBe(3);
  });

  it("leaves entity-looking text in non-json-ld state blobs untouched", () => {
    const html =
      '<html><body><script id="__NEXT_DATA__" type="application/json">' +
      '{"props":{"html":"&lt;b&gt;bold&lt;/b&gt;"}}' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__NEXT_DATA__");
    expect((rec!.data as { props: { html: string } }).props.html).toBe("&lt;b&gt;bold&lt;/b&gt;");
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

  it("finds the real assignment when an earlier reference shadows the LHS (guard)", () => {
    // A feature-detection guard mentions the variable BEFORE it is assigned. The
    // first occurrence is `if (window.__NUXT__)` — not an assignment — so a parser
    // that only inspects the first match would give up and miss the real payload.
    const html =
      "<html><body><script>" +
      "if (window.__NUXT__) { throw new Error('double init'); }\n" +
      'window.__NUXT__ = {"data":[{"slug":"hello"}],"state":{"count":3}};' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__NUXT__");
    expect(rec).toBeDefined();
    const data = rec!.data as { data: { slug: string }[]; state: { count: number } };
    expect(data.data[0]!.slug).toBe("hello");
    expect(data.state.count).toBe(3);
  });

  it("finds the real assignment when the LHS first appears inside a string literal", () => {
    // Minified bundles often carry the variable name as a plain string before the
    // actual assignment. The first `indexOf` hit lands inside that string literal.
    const html =
      "<html><body><script>" +
      'var key = "window.__APOLLO_STATE__";' +
      'window.__APOLLO_STATE__ = {"ROOT_QUERY":{"user":{"id":"u1"}}};' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__APOLLO_STATE__");
    expect(rec).toBeDefined();
    const data = rec!.data as { ROOT_QUERY: { user: { id: string } } };
    expect(data.ROOT_QUERY.user.id).toBe("u1");
  });

  it("recovers the real assignment after an earlier non-literal (IIFE) reference", () => {
    // First occurrence is assigned an IIFE (not statically parseable); the SAME
    // script later re-assigns a plain literal. The literal must still be recovered.
    const html =
      "<html><body><script>" +
      "window.__NUXT__=(function(a){return a}(1));\n" +
      'window.__NUXT__ = {"data":[{"slug":"world"}],"state":{"count":7}};' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__NUXT__");
    expect(rec).toBeDefined();
    const data = rec!.data as { data: { slug: string }[]; state: { count: number } };
    expect(data.data[0]!.slug).toBe("world");
    expect(data.state.count).toBe(7);
  });

  it("recovers a double-quoted JSON.parse(\"...\") assignment (XSS-safe SSR form)", () => {
    const html =
      "<html><body><script>" +
      'window.__APOLLO_STATE__ = JSON.parse("{\\"ROOT_QUERY\\":{\\"user\\":{\\"id\\":\\"u1\\"}}}");' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__APOLLO_STATE__");
    expect(rec).toBeDefined();
    const data = rec!.data as { ROOT_QUERY: { user: { id: string } } };
    expect(data.ROOT_QUERY.user.id).toBe("u1");
  });

  it("recovers a single-quoted JSON.parse('...') assignment", () => {
    const html =
      "<html><body><script>" +
      "window.__NUXT__ = JSON.parse('{\"data\":[{\"slug\":\"hello\"}],\"n\":3}');" +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__NUXT__");
    expect(rec).toBeDefined();
    const data = rec!.data as { data: { slug: string }[]; n: number };
    expect(data.data[0]!.slug).toBe("hello");
    expect(data.n).toBe(3);
  });

  it("decodes \\uXXXX escapes inside a JSON.parse(\"...\") argument", () => {
    const html =
      "<html><body><script>" +
      'window.__APOLLO_STATE__ = JSON.parse("{\\"name\\":\\"caf\\u00e9\\"}");' +
      "</script></body></html>";
    const rec = find(extractEmbeddedData(html), "__APOLLO_STATE__");
    expect(rec).toBeDefined();
    expect((rec!.data as { name: string }).name).toBe("café");
  });

  it("normalizes an Apollo cache recovered via the JSON.parse form", () => {
    const html =
      "<html><body><script>" +
      'window.__APOLLO_STATE__ = JSON.parse("{\\"ROOT_QUERY\\":{\\"u\\":{\\"__ref\\":\\"U:1\\"}},\\"U:1\\":{\\"id\\":\\"1\\",\\"name\\":\\"Ann\\"}}");' +
      "</script></body></html>";
    const records = extractEmbeddedData(html, { normalizeApollo: true });
    const normalized = records.find((r) => r.source === "__APOLLO_STATE__-normalized");
    expect(normalized).toBeDefined();
    expect((normalized!.data as { u: { name: string } }).u.name).toBe("Ann");
  });

  it("skips a JSON.parse call whose argument is not a string literal", () => {
    const html =
      "<html><body><script>" +
      "window.__APOLLO_STATE__ = JSON.parse(someVariable);" +
      "</script></body></html>";
    expect(find(extractEmbeddedData(html), "__APOLLO_STATE__")).toBeUndefined();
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

  it("decodeRscChunks returns [] for no chunks", () => {
    expect(decodeRscChunks([])).toEqual([]);
  });

  it("decodeRscChunks parses each row's id and JSON value", () => {
    const rows = decodeRscChunks(['1:["$","div",null,{}]\n', '2:{"name":"Bob"}\n']);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.id).toBe("1");
    expect(rows[0]!.value).toEqual(["$", "div", null, {}]);
    expect(rows[1]!.id).toBe("2");
    expect(rows[1]!.value).toEqual({ name: "Bob" });
  });

  it("decodeRscChunks reassembles a row split across two chunks before parsing", () => {
    // A single RSC row whose JSON payload is split mid-string across two pushes.
    const rows = decodeRscChunks(['3:{"na', 'me":"Split","n":7}\n']);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).toEqual({ name: "Split", n: 7 });
  });

  it("decodeRscChunks captures a single-letter type tag (module import 'I')", () => {
    const rows = decodeRscChunks(['a:I[12345,["./chunk.js"],"default"]\n']);
    expect(rows[0]!.id).toBe("a");
    expect(rows[0]!.tag).toBe("I");
    expect(rows[0]!.value).toEqual([12345, ["./chunk.js"], "default"]);
  });

  it("decodeRscChunks decodes a length-prefixed text (T) row to its text", () => {
    const rows = decodeRscChunks(["4:Tb,hello world\n"]);
    expect(rows[0]!.id).toBe("4");
    expect(rows[0]!.tag).toBe("T");
    expect(rows[0]!.value).toBe("hello world");
  });

  it("decodeRscChunks reads a T row's text by its byte length, not by newlines", () => {
    // "line1\nline2" is 11 bytes (hex b). The newline is INSIDE the length-counted
    // text — exactly why the T row is length-prefixed. A naive newline split would
    // truncate it to "line1" and drop the rest; honoring the byte length recovers it.
    const rows = decodeRscChunks(["8:Tb,line1\nline2\n", '9:{"after":true}\n']);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.id).toBe("8");
    expect(rows[0]!.tag).toBe("T");
    expect(rows[0]!.value).toBe("line1\nline2");
    // The row that follows the multi-line text still parses correctly.
    expect(rows[1]!.id).toBe("9");
    expect(rows[1]!.value).toEqual({ after: true });
  });

  it("decodeRscChunks counts a T row's length in UTF-8 bytes, not UTF-16 units", () => {
    // "é\n€" is é(2 bytes) + \n(1) + €(3) = 6 bytes (hex 6), but only 3 JS chars.
    const rows = decodeRscChunks(["a:T6,é\n€\n", "b:1\n"]);
    expect(rows[0]!.tag).toBe("T");
    expect(rows[0]!.value).toBe("é\n€");
    expect(rows[1]!.id).toBe("b");
    expect(rows[1]!.value).toBe(1);
  });

  it("decodeRscChunks falls back to the raw payload string when JSON parse fails", () => {
    const rows = decodeRscChunks(["5:$L9\n", '6:{"ok":true}\n']);
    expect(rows[0]!.id).toBe("5");
    expect(rows[0]!.value).toBe("$L9");
    expect(rows[1]!.value).toEqual({ ok: true });
  });

  it("decodeRscChunks ignores blank lines and rows with no colon", () => {
    const rows = decodeRscChunks(["\n", "garbage-no-colon\n", '7:{"a":1}\n', "\n"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).toEqual({ a: 1 });
  });

  it("extractEmbeddedData with { decodeRsc:true } adds a decoded rsc record", () => {
    const html =
      "<html><body>" +
      "<script>self.__next_f=self.__next_f||[]</script>" +
      '<script>self.__next_f.push([1,"1:{\\"page\\":\\"home\\"}\\n"])</script>' +
      '<script>self.__next_f.push([1,"2:[\\"$\\",\\"main\\",null,{}]\\n"])</script>' +
      "</body></html>";
    const records = extractEmbeddedData(html, { decodeRsc: true });
    const decoded = records.find((r) => r.source === "rsc-decoded");
    expect(decoded).toBeDefined();
    const rows = decoded!.data as RscRow[];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.value).toEqual({ page: "home" });
    expect(rows[1]!.value).toEqual(["$", "main", null, {}]);
    // The raw chunk record is still present (additive, non-breaking).
    expect(records.find((r) => r.source === "rsc")).toBeDefined();
  });

  it("extractEmbeddedData without the flag does not add a decoded rsc record", () => {
    const html =
      "<html><body>" +
      '<script>self.__next_f.push([1,"1:{\\"page\\":\\"home\\"}\\n"])</script>' +
      "</body></html>";
    const records = extractEmbeddedData(html);
    expect(records.find((r) => r.source === "rsc-decoded")).toBeUndefined();
    expect(records.find((r) => r.source === "rsc")).toBeDefined();
  });

  it("with { normalizeApollo:true } adds a normalized record and keeps the raw one", () => {
    const html =
      "<html><body><script>" +
      "window.__APOLLO_STATE__ = " +
      JSON.stringify({
        ROOT_QUERY: { __typename: "Query", product: { __ref: "Product:1" } },
        "Product:1": { __typename: "Product", id: "1", name: "Widget" },
      }) +
      ";</script></body></html>";
    const records = extractEmbeddedData(html, { normalizeApollo: true });
    const normalized = records.find((r) => r.source === "__APOLLO_STATE__-normalized");
    expect(normalized).toBeDefined();
    const data = normalized!.data as { product: { name: string; id: string } };
    expect(data.product.name).toBe("Widget");
    expect(data.product.id).toBe("1");
    // The raw flat cache record is still present (additive, non-breaking).
    expect(records.find((r) => r.source === "__APOLLO_STATE__")).toBeDefined();
  });

  it("without the normalizeApollo flag does not add a normalized record", () => {
    const html =
      "<html><body><script>" +
      'window.__APOLLO_STATE__ = {"ROOT_QUERY":{"x":{"__ref":"X:1"}},"X:1":{"y":1}};' +
      "</script></body></html>";
    const records = extractEmbeddedData(html);
    expect(records.find((r) => r.source === "__APOLLO_STATE__-normalized")).toBeUndefined();
    expect(records.find((r) => r.source === "__APOLLO_STATE__")).toBeDefined();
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

describe("normalizeApolloState", () => {
  it("resolves a __ref pointer into the referenced entity from ROOT_QUERY", () => {
    const state = {
      ROOT_QUERY: { __typename: "Query", user: { __ref: "User:7" } },
      "User:7": { __typename: "User", id: "7", name: "Ada" },
    };
    const out = normalizeApolloState(state) as { user: { id: string; name: string } };
    expect(out.user.id).toBe("7");
    expect(out.user.name).toBe("Ada");
  });

  it("resolves an array of __ref pointers", () => {
    const state = {
      ROOT_QUERY: {
        products: [{ __ref: "Product:1" }, { __ref: "Product:2" }],
      },
      "Product:1": { id: "1", name: "Widget" },
      "Product:2": { id: "2", name: "Gadget" },
    };
    const out = normalizeApolloState(state) as { products: { id: string; name: string }[] };
    expect(out.products.map((p) => p.name)).toEqual(["Widget", "Gadget"]);
  });

  it("resolves nested refs and a shared (diamond) ref fully in both branches", () => {
    const state = {
      ROOT_QUERY: {
        a: { __ref: "Product:1" },
        b: { __ref: "Product:2" },
      },
      "Product:1": { id: "1", vendor: { __ref: "Vendor:9" } },
      "Product:2": { id: "2", vendor: { __ref: "Vendor:9" } },
      "Vendor:9": { id: "9", name: "Acme" },
    };
    const out = normalizeApolloState(state) as {
      a: { vendor: { name: string } };
      b: { vendor: { name: string } };
    };
    // Shared, non-cyclic ref must resolve fully in BOTH branches.
    expect(out.a.vendor.name).toBe("Acme");
    expect(out.b.vendor.name).toBe("Acme");
  });

  it("breaks a true cycle by leaving the back-edge as an unresolved __ref", () => {
    const state = {
      ROOT_QUERY: { me: { __ref: "User:A" } },
      "User:A": { id: "A", friend: { __ref: "User:B" } },
      "User:B": { id: "B", friend: { __ref: "User:A" } },
    };
    // Must terminate (no infinite recursion) and keep output JSON-safe.
    const out = normalizeApolloState(state) as {
      me: { id: string; friend: { id: string; friend: unknown } };
    };
    expect(out.me.id).toBe("A");
    expect(out.me.friend.id).toBe("B");
    // The back-edge A->B->A is cut, leaving the raw pointer (no cycle in output).
    expect(out.me.friend.friend).toEqual({ __ref: "User:A" });
    expect(() => JSON.stringify(out)).not.toThrow();
  });

  it("leaves a dangling __ref (missing entity) untouched", () => {
    const state = { ROOT_QUERY: { ghost: { __ref: "Missing:1" } } };
    const out = normalizeApolloState(state) as { ghost: unknown };
    expect(out.ghost).toEqual({ __ref: "Missing:1" });
  });

  it("denormalizes every entity when there is no ROOT_QUERY", () => {
    const state = {
      "Product:1": { id: "1", vendor: { __ref: "Vendor:9" } },
      "Vendor:9": { id: "9", name: "Acme" },
    };
    const out = normalizeApolloState(state) as Record<string, { vendor?: { name: string } }>;
    expect(out["Product:1"]!.vendor!.name).toBe("Acme");
  });

  it("does not treat an object with extra keys alongside __ref as a pointer", () => {
    // A genuine entity field that happens to carry a __ref-like key plus data
    // must be passed through, not resolved (Apollo refs are solely { __ref }).
    const state = {
      ROOT_QUERY: { weird: { __ref: "X:1", extra: true } },
      "X:1": { id: "1" },
    };
    const out = normalizeApolloState(state) as { weird: { __ref: string; extra: boolean } };
    expect(out.weird).toEqual({ __ref: "X:1", extra: true });
  });
});
