import { describe, it, expect } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

// Synthetic, hand-written documentation-page shapes. Each block below is one cause found
// in the Phase 5 / S3 docs failure diagnosis (code blocks, tables, heading permalinks,
// escaping, main-content selection when a page has no <main>).

describe("htmlToMarkdown: documentation pages", () => {
  describe("code blocks", () => {
    it("fences a bare <pre> (no <code> child) and keeps lines, indentation and symbols verbatim", () => {
      const html =
        "<main><p>Try it:</p><pre>&gt;&gt;&gt; squares = []\n&gt;&gt;&gt; for x in range(3):\n...     squares.append(x**2)\n&gt;&gt;&gt; squares\n[0, 1, 4]\n</pre></main>";
      const md = htmlToMarkdown(html);
      expect(md).toContain("```\n>>> squares = []\n>>> for x in range(3):\n...     squares.append(x**2)\n>>> squares\n[0, 1, 4]\n```");
      expect(md).not.toContain("\\>");
      expect(md).not.toContain("\\*");
    });

    it("flattens syntax-highlight spans and keeps the language from the class", () => {
      const html =
        '<main><div class="highlight"><pre><code class="language-ts"><span class="k">const</span> <span class="n">a</span> = <span class="mi">1</span>;\n<span class="k">let</span> b_c = a * 2;</code></pre></div></main>';
      const md = htmlToMarkdown(html);
      expect(md).toContain("```ts\nconst a = 1;\nlet b_c = a * 2;\n```");
    });

    it("reads the language from a wrapper div class (highlight-python)", () => {
      const html = '<main><div class="highlight-python notranslate"><div class="highlight"><pre><span></span>print("hi")\n</pre></div></div></main>';
      expect(htmlToMarkdown(html)).toContain('```python\nprint("hi")\n```');
    });

    it("drops copy buttons and line-number gutters inside code blocks", () => {
      const html =
        '<main><div class="code"><button class="copy">Copy</button><pre><code><span class="linenos">1</span>npm install foo\n<span class="linenos">2</span>npm run build</code></pre></div></main>';
      const md = htmlToMarkdown(html);
      expect(md).toContain("```\nnpm install foo\nnpm run build\n```");
      expect(md).not.toContain("Copy");
    });

    it("keeps inline code as backticks", () => {
      expect(htmlToMarkdown("<main><p>Call <code>list.pop(i)</code> now.</p></main>")).toContain("`list.pop(i)`");
    });
  });

  describe("text escaping", () => {
    it("does not backslash-escape identifiers, numbering or operators in prose", () => {
      const html =
        "<main><h1>5. Data Structures</h1><p>Use snake_case_name or my_var_ with a - b, x*y and a = b. Version 3.2 (stable) [beta].</p></main>";
      const md = htmlToMarkdown(html);
      expect(md).toContain("# 5. Data Structures");
      expect(md).toContain("snake_case_name");
      expect(md).toContain("a - b, x*y and a = b");
      expect(md).toContain("Version 3.2 (stable) [beta].");
      expect(md).not.toMatch(/\\[_.\-*=()[\]]/);
    });

    it("keeps a text node that starts like a list item or heading readable as plain text", () => {
      const md = htmlToMarkdown("<main><p>1. first thing</p><p># not a heading</p></main>");
      expect(md).toContain("1. first thing");
      expect(md).toContain("# not a heading");
    });
  });

  describe("tables", () => {
    const apiTable =
      "<main><h2>Options</h2><table><thead><tr><th>Name</th><th>Type</th><th>Default</th></tr></thead>" +
      "<tbody><tr><td><code>timeout</code></td><td>number</td><td>30</td></tr>" +
      "<tr><td><code>retries</code></td><td>number</td><td>3 | 5</td></tr></tbody></table></main>";

    it("renders a data table as a pipe table with a header separator", () => {
      const md = htmlToMarkdown(apiTable);
      expect(md).toContain("| Name | Type | Default |");
      expect(md).toContain("| --- | --- | --- |");
      expect(md).toContain("| `timeout` | number | 30 |");
    });

    it("escapes a literal pipe inside a cell", () => {
      expect(htmlToMarkdown(apiTable)).toContain("| `retries` | number | 3 \\| 5 |");
    });

    it("treats a header-less table's first row as the header", () => {
      const md = htmlToMarkdown("<main><table><tr><td>Key</td><td>Value</td></tr><tr><td>a</td><td>1</td></tr></table></main>");
      expect(md).toContain("| Key | Value |\n| --- | --- |\n| a | 1 |");
    });

    it("does not turn a one-row layout/admonition table into a pipe table", () => {
      const md = htmlToMarkdown(
        '<main><table><tbody><tr><td class="icon">Note</td><td class="content">Keep this around for the next release of the tool.</td></tr></tbody></table></main>',
      );
      expect(md).toContain("Note");
      expect(md).toContain("Keep this around for the next release of the tool.");
      expect(md).not.toContain("| ---");
    });
  });

  describe("heading permalinks", () => {
    it("removes pilcrow / hash / empty permalink anchors from headings", () => {
      const html =
        '<main><h1>Title<a class="headerlink" href="#title" title="Link to this heading">&para;</a></h1>' +
        '<h2 id="a">Install<a href="#a" aria-label="Permalink to this section">#</a></h2>' +
        '<h3>Usage<a class="anchor" href="#usage"></a></h3></main>';
      const md = htmlToMarkdown(html);
      expect(md).toContain("# Title\n");
      expect(md).toContain("## Install\n");
      expect(md).toContain("### Usage");
      expect(md).not.toContain("](#");
      expect(md).not.toContain("¶");
    });

    it("keeps a heading whose text is itself the link", () => {
      const md = htmlToMarkdown('<main><h2><a href="/docs/install">Installation</a></h2></main>');
      expect(md).toContain("Installation");
    });
  });

  describe("main content selection", () => {
    it('uses [role="main"] when a docs page has no <main>/<article>, dropping sidebars and breadcrumbs', () => {
      const html =
        "<body>" +
        '<div class="related" role="navigation"><ul><li><a href="/">index</a></li><li><a href="/next">next</a></li></ul></div>' +
        '<div class="sphinxsidebar" role="navigation"><h3>Table of Contents</h3><ul><li>Chapter one entry</li><li>Chapter two entry</li></ul></div>' +
        '<div class="document"><div class="body" role="main"><h1>Data Structures</h1><p>This chapter describes lists in more detail and adds some new things as well.</p></div></div>' +
        "</body>";
      const md = htmlToMarkdown(html);
      expect(md).toContain("# Data Structures");
      expect(md).toContain("This chapter describes lists in more detail");
      expect(md).not.toContain("Table of Contents");
      expect(md).not.toContain("Chapter one entry");
      expect(md).not.toContain("index");
    });

    it("strips navigation and complementary landmarks even when the page falls back to <body>", () => {
      const html =
        '<body><div role="navigation"><a href="/a">Site menu entry</a></div>' +
        '<div class="page"><h1>Guide</h1><p>Real guide text that is long enough to count as the main body of the page.</p></div>' +
        '<div role="complementary"><p>Related links panel</p></div></body>';
      const md = htmlToMarkdown(html);
      expect(md).toContain("Real guide text");
      expect(md).not.toContain("Site menu entry");
      expect(md).not.toContain("Related links panel");
    });

    it("keeps prose when [role=main] is only a tiny wrapper and the real article is elsewhere", () => {
      const html =
        '<body><div role="main"></div><div class="content"><h1>Reference</h1><p>The substantive reference text lives outside the empty landmark wrapper here.</p></div></body>';
      expect(htmlToMarkdown(html)).toContain("substantive reference text");
    });
  });

  describe("tabs and collapsed sections (guard)", () => {
    it("keeps content from hidden tab panels and closed <details>", () => {
      const html =
        '<main><div role="tablist"><button role="tab">npm</button><button role="tab">yarn</button></div>' +
        '<div role="tabpanel"><pre><code>npm install foo</code></pre></div>' +
        '<div role="tabpanel" hidden><pre><code>yarn add foo</code></pre></div>' +
        "<details><summary>More options</summary><p>Set the verbose flag to see every request.</p></details></main>";
      const md = htmlToMarkdown(html);
      expect(md).toContain("npm install foo");
      expect(md).toContain("yarn add foo");
      expect(md).toContain("More options");
      expect(md).toContain("Set the verbose flag");
    });
  });
});
