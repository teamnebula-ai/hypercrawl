import { describe, it, expect } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

// Phase 8 F4: generic main-content selection. Hand-written loopback shapes (no third-party HTML):
// a lone small <article> banner that is not the page's content, and key content that sits just
// outside <main>; plus guards where today's selection is right and must not change.

const prose = (n: number, word: string) =>
  Array.from({ length: n }, (_, i) => `${word} sentence number ${i} describes the item in plain words.`).join(" ");

const tiles = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `<div class="tile"><h2>Workshop number ${i} for the whole family</h2><p>Bring the kids along on Saturday morning number ${i} and build a small wooden project together with our staff.</p><a href="/w/${i}">Details</a></div>`,
  ).join("");

describe("htmlToMarkdown: a small <article> that is not the page's content", () => {
  it("falls back to the page when a lone banner <article> holds a tiny share of the visible text", () => {
    const html = `<body><div class="app-header"><a href="/">Home</a><a href="/help">Help</a></div>
      <div id="root"><div class="hero"><article id="promo-banner"><h3>Big Savings All Week</h3><p>Fast free delivery on many items.</p></article></div>
      <div class="content">${tiles(12)}</div></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Big Savings All Week");
    expect(md).toContain("Workshop number 0 for the whole family");
    expect(md).toContain("Saturday morning number 11");
  });

  it("keeps a short <article> when it still holds a fair share of the page (a brief news item)", () => {
    const html = `<body><div class="topbar"><a href="/">Home</a><a href="/news">News</a><a href="/sport">Sport</a></div>
      <article><h1>Bridge reopens</h1><p>${prose(4, "Brief")}</p></article>
      <div class="legal">Copyright notice and a short line about cookies and terms of use for this site, plus contact details for the newsroom and the switchboard.</div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Brief sentence number 3");
    expect(md).not.toContain("Copyright notice");
  });

  it("keeps an article page with nav, footer and a link sidebar unchanged (article only)", () => {
    const html = `<body><nav><a href="/">Home</a></nav><div class="layout">
      <article><h1>Long Read</h1><p>${prose(20, "Body")}</p></article>
      <div class="sidebar"><h4>Popular</h4><ul>${Array.from({ length: 8 }, (_, i) => `<li><a href="/p/${i}">Popular story ${i}</a></li>`).join("")}</ul></div>
      </div><footer><p>Footer text</p></footer></body>`;
    expect(htmlToMarkdown(html)).toBe(`# Long Read\n\n${prose(20, "Body")}`);
  });

  it("keeps every small <article> of a listing page with no <main> (the share is the sum)", () => {
    const items = Array.from({ length: 20 }, (_, i) => `<article><h2>Listing ${i}</h2><p>Short summary for listing ${i} here.</p></article>`).join("");
    const html = `<body><div class="masthead">Site name and tagline that is reasonably long for a masthead.</div>${items}</body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Listing 0");
    expect(md).toContain("Short summary for listing 19 here.");
    expect(md).not.toContain("Site name and tagline");
  });

  it("keeps a docs page with role=main and a sidebar unchanged", () => {
    const html = `<body><div class="sphinxsidebar"><h3>Contents</h3><ul><li><a href="#a">Install</a></li><li><a href="#b">Usage</a></li></ul></div>
      <div role="main"><h1>Install</h1><p>${prose(6, "Docs")}</p><pre><code>npm install thing</code></pre></div></body>`;
    expect(htmlToMarkdown(html)).toBe(`# Install\n\n${prose(6, "Docs")}\n\n\`\`\`\nnpm install thing\n\`\`\``);
  });
});

describe("htmlToMarkdown: content just outside <main>", () => {
  it("keeps a heading block that sits beside <main> under the same parent", () => {
    const html = `<body><div id="app"><div class="utility"><button>Ship to 12345</button></div>
      <main><h1>Home</h1><p>${prose(6, "Main")}</p></main>
      <div class="panel"><h3>Fresh picks and seasonal ideas every week.</h3><form><input placeholder="Email"><button>Join</button></form><a href="/privacy">Privacy</a></div>
      <footer><p>Footer text</p></footer></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Main sentence number 5");
    expect(md).toContain("Fresh picks and seasonal ideas every week.");
    expect(md).not.toContain("Ship to 12345");
    expect(md).not.toContain("Footer text");
  });

  it("keeps a hero heading just before <main>, in document order", () => {
    const html = `<body><div class="page"><div class="hero"><h1>Winter Sale Starts Today</h1></div>
      <main><p>${prose(6, "Main")}</p></main></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Winter Sale Starts Today");
    expect(md.indexOf("Winter Sale Starts Today")).toBeLessThan(md.indexOf("Main sentence number 0"));
  });

  it("does not pull in a link-dense menu beside <main>, even with headings", () => {
    const links = Array.from({ length: 15 }, (_, i) => `<li><a href="/d/${i}">Department number ${i}</a></li>`).join("");
    const html = `<body><div id="app"><div class="mega"><h4>Shop by department</h4><ul>${links}</ul></div>
      <main><h1>Home</h1><p>${prose(6, "Main")}</p></main></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).not.toContain("Shop by department");
    expect(md).not.toContain("Department number 3");
  });

  it("does not pull in a sibling block marked as cookie, newsletter or recommendations", () => {
    const html = `<body><div id="app"><main><h1>Home</h1><p>${prose(6, "Main")}</p></main>
      <div class="cookie-banner"><h3>We value your privacy settings here</h3><p>Accept or reject the optional cookies.</p></div>
      <div class="recommendations"><h3>You may also like these picks</h3><p>A short line about related items.</p></div></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).not.toContain("We value your privacy");
    expect(md).not.toContain("You may also like");
  });

  it("does not repeat a prose section that sits inside a sibling of <main>", () => {
    const html = `<body><div id="app"><main><h1>The Shirt</h1><p>${prose(6, "Gallery")}</p></main>
      <div class="below"><section id="description"><h2>Material</h2><p>Cut from organic cotton for a breathable, versatile weight and washed for a soft, lived-in hand. ${prose(2, "Fabric")}</p></section></div></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md.split("Cut from organic cotton").length - 1).toBe(1);
  });
});
