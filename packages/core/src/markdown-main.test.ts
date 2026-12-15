import { describe, it, expect } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

// Synthetic, hand-written shapes from the Phase 5 fetch-first dev check: plain (un-rendered) HTML
// whose primary content sits OUTSIDE <main>. Rendering hid the gap; serving the fetched HTML exposed it.

const prose = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} sentence number ${i} carries real product detail.`).join(" ");

describe("htmlToMarkdown: content outside <main>", () => {
  it("keeps a prose section that sits outside <main> (product description below a gallery main)", () => {
    const html = `<body><main><h1>The Shirt</h1><p>${prose(12, "Gallery")}</p></main>
      <div id="main-content"><section id="description"><h2><button>Material</button></h2>
      <div class="collapsible" role="region"><p>Cut from 6-oz. organic cotton for a breathable, versatile weight and washed for a soft, lived-in hand. ${prose(3, "Fabric")}</p></div></section></div>
      <footer><p>Footer links</p></footer></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Gallery sentence number 0");
    expect(md).toContain("Cut from 6-oz. organic cotton");
    expect(md).not.toContain("Footer links");
  });

  it("falls back to the page when <main> is a near-empty shell and the content is elsewhere", () => {
    const html = `<body><main><div id="app"></div><p>Menu</p></main>
      <div class="listings"><ul>${Array.from({ length: 30 }, (_, i) => `<li><a href="/p/${i}">Road bike number ${i} for sale in good condition</a></li>`).join("")}</ul></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Road bike number 0 for sale");
    expect(md).toContain("Road bike number 29 for sale");
  });

  it("does not pull in short promotional blocks outside <main>", () => {
    const html = `<body><main><h1>Article</h1><p>${prose(10, "Body")}</p></main>
      <section class="promo"><p>Sign up for our newsletter today.</p></section>
      <div class="related"><a href="/a">Related one</a><a href="/b">Related two</a></div></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Body sentence number 9");
    expect(md).not.toContain("Sign up for our newsletter");
    expect(md).not.toContain("Related one");
  });

  it("does not pull in a cart drawer or upsell section outside <main>, even with paragraph text", () => {
    const html = `<body><main><h1>Lip Trio</h1><p>${prose(8, "Product")}</p></main>
      <section id="cart-drawer" class="drawer cart"><p>You're $35.00 away from free U.S. shipping. Your cart is empty, so continue shopping and complete the gift with one of these bestselling picks chosen just for you this season.</p></section>
      <section class="recommendations"><p>Customers also bought these items and loved them, so here are more picks we think you will like based on what is in your bag right now.</p></section></body>`;
    const md = htmlToMarkdown(html);
    expect(md).toContain("Product sentence number 7");
    expect(md).not.toContain("free U.S. shipping");
    expect(md).not.toContain("Customers also bought");
  });

  it("does not pull in a run of short marketing blurbs outside <main>", () => {
    const html = `<body><main><h1>Plant</h1><p>${prose(8, "Plant")}</p></main>
      <section class="values"><h3>Expert Guidance</h3><p>Success starts with choosing the right plants. We'll make sure you do.</p>
      <h3>Connect</h3><p>Community is everything. Our workshops and events help you learn and connect.</p>
      <h3>Service</h3><p>Our dedicated team is always available to assist, no question too small or too silly!</p></section></body>`;
    expect(htmlToMarkdown(html)).not.toContain("Expert Guidance");
  });

  it("leaves a reader-comments section outside <main> out", () => {
    const html = `<body><main><h1>Article</h1><p>${prose(8, "Body")}</p></main>
      <section id="comments" class="comments-area"><p>Great article, I really enjoyed the part about video controls and would love to see a follow-up on captions and subtitles styling soon.</p><p>Same here, the object-view-box trick saved me a lot of time on a client project last week, thanks for writing this up so clearly.</p></section></body>`;
    expect(htmlToMarkdown(html)).not.toContain("Great article");
  });

  it("judges a section by its wrappers too (a plain section inside a comments wrapper stays out)", () => {
    const html = `<body><main><h1>Article</h1><p>${prose(8, "Body")}</p></main>
      <div class="related-ads-comments"><section class="respond-area"><p>Great article, I really enjoyed the part about video controls and would love to see a follow-up on captions and subtitles styling soon.</p><p>Same here, the object-view-box trick saved me a lot of time on a client project last week, thanks for writing this up so clearly.</p></section></div></body>`;
    expect(htmlToMarkdown(html)).not.toContain("Great article");
  });

  it("keeps a normal page with all content inside <main> unchanged", () => {
    const html = `<body><header><p>Site header</p></header><main><h1>Title</h1><p>${prose(5, "Main")}</p></main></body>`;
    expect(htmlToMarkdown(html)).toBe(`# Title\n\n${prose(5, "Main")}`);
  });
});
