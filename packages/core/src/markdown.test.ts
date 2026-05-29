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
