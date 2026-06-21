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
