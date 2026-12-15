import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

const STATE = '{"__browser":{"name":"chrome","mobile":false},"__constants":{},"__data":{"api_url":"https://api.example.com","items":[1,2,3]}}';

describe("htmlToMarkdown: embedded JSON state is not content", () => {
  it("drops a hidden textarea that carries the app's JSON state", () => {
    const md = htmlToMarkdown(`<body><textarea id="init-data" style="display:none">${STATE}</textarea><div id="root"></div></body>`);
    expect(md).toBe("");
  });

  it("drops a [hidden] element holding a JSON array", () => {
    const md = htmlToMarkdown(`<body><div hidden>[{"id":1,"name":"a"},{"id":2,"name":"b"}]</div><main><p>Real text.</p></main></body>`);
    expect(md).toBe("Real text.");
  });

  it("keeps a visible code sample that shows JSON", () => {
    const md = htmlToMarkdown(`<main><p>Example response:</p><pre><code>{"ok": true, "items": [1, 2]}</code></pre></main>`);
    expect(md).toContain('{"ok": true, "items": [1, 2]}');
  });

  it("keeps hidden prose (tabs, accordions)", () => {
    const md = htmlToMarkdown(`<main><p>Visible.</p><div style="display: none"><p>Second tab prose stays.</p></div></main>`);
    expect(md).toContain("Second tab prose stays.");
  });

  it("keeps a visible textarea's plain text", () => {
    const md = htmlToMarkdown(`<main><p>Notes:</p><textarea>Plain words a user typed.</textarea></main>`);
    expect(md).toContain("Plain words a user typed.");
  });
});
