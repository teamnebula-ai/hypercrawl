import { describe, it, expect } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

describe("htmlToMarkdown", () => {
  it("converts headings and paragraphs to markdown", () => {
    const md = htmlToMarkdown("<main><h1>Title</h1><p>Hello <b>world</b></p></main>");
    expect(md).toContain("# Title");
    expect(md).toContain("Hello **world**");
  });
  it("strips script/style/nav noise", () => {
    const html = "<body><nav>menu</nav><script>alert(1)</script><main><p>keep me</p></main></body>";
    const md = htmlToMarkdown(html);
    expect(md).toContain("keep me");
    expect(md).not.toContain("alert");
    expect(md).not.toContain("menu");
  });
  it("prefers <main> content over the full body", () => {
    const html = "<body><header>site</header><main><p>article body</p></main></body>";
    expect(htmlToMarkdown(html)).toBe("article body");
  });
  it("falls back to body when <main> is an empty CMS shell (#230 lincoln)", () => {
    // Sitecore ships `<main class="main component-view">` with no readable text while
    // the company copy lives as siblings under body. Preferring that empty main used
    // to yield EMPTY markdown despite a full page of content.
    const html =
      "<body><nav>menu</nav>" +
      '<main class="main component-view"><div data-placeholder="true"></div></main>' +
      '<div class="content"><h1>Company</h1><p>Lincoln Electric is a welding equipment manufacturer.</p></div>' +
      "</body>";
    const md = htmlToMarkdown(html);
    expect(md).toContain("Company");
    expect(md).toContain("Lincoln Electric");
    expect(md).not.toContain("menu");
  });
  it("captures every top-level <article> on a listing page with no <main>", () => {
    // Blog/news index pages repeat <article> per item and often have no <main>
    // wrapper. cheerio's .html() returns only the FIRST match's inner HTML, so the
    // old selection silently dropped every article after the first.
    const html =
      "<body><header>site</header>" +
      "<article><h2>Post A</h2><p>body A</p></article>" +
      "<article><h2>Post B</h2><p>body B</p></article>" +
      "<article><h2>Post C</h2><p>body C</p></article>" +
      "<footer>foot</footer></body>";
    const md = htmlToMarkdown(html);
    for (const post of ["Post A", "Post B", "Post C", "body A", "body B", "body C"]) {
      expect(md).toContain(post);
    }
    expect(md).not.toContain("foot");
  });
  it("does not double-count a nested <article> inside another article", () => {
    const html =
      "<body><article><h2>Outer</h2><article><h3>Inner comment</h3></article></article></body>";
    const md = htmlToMarkdown(html);
    expect(md).toContain("Outer");
    expect(md).toContain("Inner comment");
    // "Inner comment" must appear exactly once (not duplicated by capturing the
    // nested article both standalone and within its parent).
    expect(md.match(/Inner comment/g)?.length).toBe(1);
  });
  it("joins multiple top-level <main> regions", () => {
    const html =
      "<body><main><p>first main</p></main><main><p>second main</p></main></body>";
    const md = htmlToMarkdown(html);
    expect(md).toContain("first main");
    expect(md).toContain("second main");
  });
  it("keeps an <article>'s own <header> title (HTML5 contextual header, not page chrome)", () => {
    // A blog/news index wraps each post's <h2> title in <article><header>. The old
    // code removed EVERY <header> globally, so every post title was silently lost —
    // only the excerpts survived (the same data-loss class as the multi-<article> fix).
    const html =
      "<body>" +
      "<article><header><h2>First Post Title</h2><time>2026</time></header><p>Excerpt one.</p></article>" +
      "<article><header><h2>Second Post Title</h2></header><p>Excerpt two.</p></article>" +
      "</body>";
    const md = htmlToMarkdown(html);
    for (const t of ["First Post Title", "Second Post Title", "Excerpt one.", "Excerpt two."]) {
      expect(md).toContain(t);
    }
  });
  it("keeps a content section's <header>/<footer> but still strips page-level chrome", () => {
    // Page-level <header>/<footer> (nearest sectioning root is <body>) are chrome and
    // must go; a <header>/<footer> scoped to <main>/<article> is that content's own
    // introductory/metadata block and must stay.
    const html =
      "<body>" +
      "<header>Site Nav Home About</header>" +
      "<main><header><h1>Page Heading</h1></header>" +
      "<article><header><h2>My Post</h2></header><p>content body</p><footer>By Ada Lovelace</footer></article>" +
      "</main>" +
      "<footer>Site Footer © 2026</footer>" +
      "</body>";
    const md = htmlToMarkdown(html);
    for (const keep of ["Page Heading", "My Post", "content body", "By Ada Lovelace"]) {
      expect(md).toContain(keep);
    }
    expect(md).not.toContain("Site Nav Home About");
    expect(md).not.toContain("Site Footer");
  });
  it("preserves content wrapped in a <form> (JSF/PrimeFaces/ASP.NET tables)", () => {
    // OregonBuys (PrimeFaces) and Cal eProcure (PeopleSoft) wrap their entire
    // results table inside a <form>; we must keep that content, not delete it.
    const html =
      "<body><form id='j_id'><h1>Open Bids</h1>" +
      "<a href='bidDetail?docId=S-1'>RFP One</a></form></body>";
    const md = htmlToMarkdown(html);
    expect(md).toContain("# Open Bids");
    expect(md).toContain("RFP One");
    expect(md).toContain("bidDetail?docId=S-1");
  });
});

describe("htmlToMarkdown reuse", () => {
  it("converts one document once when the crawl path asks for it again (acceptance check, body check, result)", async () => {
    const { markdownCacheStats } = await import("./markdown.js");
    const html = `<html><body><main><h1>Reuse ${Math.random()}</h1><p>${"Some body text. ".repeat(40)}</p></main></body></html>`;
    const before = markdownCacheStats();
    const a = htmlToMarkdown(html);
    const b = htmlToMarkdown(html);
    const c = htmlToMarkdown(html);
    const after = markdownCacheStats();
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(after.misses - before.misses).toBe(1);
    expect(after.hits - before.hits).toBe(2);
  });

  it("keeps different documents apart and stays bounded", async () => {
    const { markdownCacheStats } = await import("./markdown.js");
    const outs = Array.from({ length: 40 }, (_, i) => htmlToMarkdown(`<html><body><main><h1>Doc ${i}</h1><p>unique ${i} ${"x ".repeat(30)}</p></main></body></html>`));
    expect(new Set(outs).size).toBe(40);
    expect(markdownCacheStats().size).toBeLessThanOrEqual(8);
  });
});
