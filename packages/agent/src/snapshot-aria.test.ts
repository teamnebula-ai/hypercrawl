import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { ariaElements, compactAriaSnapshot, createDriver } from "@hypercrawl/browser";
import { createPlaywrightDriverPage } from "@hypercrawl/browser";
import { DEFAULT_MAX_MARKDOWN_CHARS, runAgent, snapshotToText } from "./loop.js";
import { createGuard } from "@hypercrawl/browser";
import { ALL_TOOL_TYPES } from "@hypercrawl/browser";
import type { AgentMessage, AgentModel, AssistantTurn, PageSnapshot, ToolSpec } from "@hypercrawl/browser";

const PAGE = `<!doctype html><html><head><title>Order desk</title></head><body>
  <nav><a href="/home">Home</a> <a href="/help">Help</a></nav>
  <main><h1>Place an order</h1><p>Orders placed before noon ship the same day.</p>
  <label>Quantity <input id="qty" type="number" value="1"></label>
  <label>Notes <textarea id="notes"></textarea></label>
  <button id="add" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Add to basket</button>
  <p>Basket: <span id="count">0</span></p>
  <table><tr><th>Order</th><th>Action</th></tr><tr><td>NW-1</td><td><button onclick="document.getElementById('tracked').textContent='yes'">Track</button></td></tr></table>
  <p>Tracked: <span id="tracked">no</span></p></main></body></html>`;

let browser: Browser | null = null;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = null; // No Chromium here: the real-browser cases skip.
}
const real = browser ? it : it.skip;

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGE); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function freshPage(): Promise<Page> {
  const ctx = await browser!.newContext();
  const page = await ctx.newPage();
  await page.goto(base);
  return page;
}

describe("aria snapshot helpers", () => {
  it("compacts the tree and parses refs (including inline row cells)", () => {
    const raw = [
      "- generic [active] [ref=e1]:",
      "  - navigation \"Primary\" [ref=e2]:",
      "    - list [ref=e3]:",
      "      - listitem [ref=e4]:",
      "        - link \"Home\" [ref=e5] [cursor=pointer]:",
      "          - /url: /home",
      "  - generic [ref=e6]:",
      "    - text: Notes",
      "    - textbox \"Notes\" [ref=e7]",
      "  - button \"Say \\\"hi\\\"\" [ref=e9] [cursor=pointer]: Say",
      "  - list [ref=e10]:",
      "    - listitem [ref=e11]: \"Weight: 340 g\"",
      "  - table [ref=e12]:",
      "    - rowgroup [ref=e13]:",
      "      - row \"NW-1 Shipped Track\" [ref=e14]:",
      "        - cell \"NW-1\" [ref=e15]",
      "        - cell \"Shipped\" [ref=e16]",
      "        - cell \"Track\" [ref=e17]:",
      "          - button \"Track\" [ref=e18]",
    ].join("\n");
    const aria = compactAriaSnapshot(raw);
    expect(aria).toBe([
      'navigation "Primary"',
      '  link "Home" [e5]',
      'textbox "Notes" [e7]',
      'button "Say \\"hi\\"" [e9]',
      "Weight: 340 g",
      'row: NW-1 | Shipped | button "Track" [e18]',
    ].join("\n"));
    expect(ariaElements(aria)).toEqual([
      { ref: "e5", role: "link", name: "Home", selector: "aria-ref=e5" },
      { ref: "e7", role: "textbox", name: "Notes", selector: "aria-ref=e7" },
      { ref: "e9", role: "button", name: 'Say "hi"', selector: "aria-ref=e9" },
      { ref: "e18", role: "button", name: "Track", selector: "aria-ref=e18" },
    ]);
  });

  it("snapshotToText renders the tree, no element list, under the same cap", () => {
    const snap: PageSnapshot = { url: "https://x.test/", title: "T", markdown: "", elements: [], mode: "aria", aria: `button "Go" [e1]\n${"filler text line\n".repeat(2000)}` };
    const text = snapshotToText(snap);
    expect(text).toContain("ARIA SNAPSHOT");
    expect(text).toContain('button "Go" [e1]');
    expect(text).not.toContain("ELEMENTS:");
    expect(text).toContain("[page markdown truncated:");
    expect(text.length).toBeLessThan(DEFAULT_MAX_MARKDOWN_CHARS + 400);
  });
});

describe("aria snapshot mode (real Chromium)", () => {
  real("returns an aria tree whose refs drive click and type", async () => {
    const page = await freshPage();
    const driver = createDriver(createPlaywrightDriverPage(page));
    const snap = await driver.readPage({ snapshot: "aria" });
    expect(snap.mode).toBe("aria");
    expect(snap.markdown).toBe("");
    expect(snap.aria).toContain("Orders placed before noon ship the same day.");
    const button = snap.elements.find((e) => e.role === "button" && e.name === "Add to basket")!;
    const notes = snap.elements.find((e) => e.role === "textbox" && e.name === "Notes")!;
    expect(button.ref).toMatch(/^e\d+$/);
    await driver.click({ ref: button.ref });
    await driver.click({ ref: button.ref });
    expect(await page.textContent("#count")).toBe("2");
    await driver.type({ ref: notes.ref, text: "leave at the door" });
    expect(await page.inputValue("#notes")).toBe("leave at the door");
    await page.context().close();
  });

  real("resolves refs written inline in table rows, and refs from an earlier snapshot", async () => {
    const page = await freshPage();
    const driver = createDriver(createPlaywrightDriverPage(page));
    const first = await driver.readPage({ snapshot: "aria" });
    expect(first.aria).toMatch(/row: NW-1 \| button "Track" \[e\d+\]/);
    const track = first.elements.find((e) => e.name === "Track")!;
    const add = first.elements.find((e) => e.name === "Add to basket")!;
    await driver.click({ ref: track.ref });
    expect(await page.textContent("#tracked")).toBe("yes");
    await driver.readPage({ snapshot: "aria" });
    await driver.click({ ref: add.ref });
    expect(await page.textContent("#count")).toBe("1");
    await page.context().close();
  });

  real("keeps refs stable across snapshots of the same page", async () => {
    const page = await freshPage();
    const driver = createDriver(createPlaywrightDriverPage(page));
    const a = await driver.readPage({ snapshot: "aria" });
    await page.evaluate(() => { (globalThis as any).document.querySelector("main").insertAdjacentHTML("beforeend", "<button>Late button</button>"); });
    const b = await driver.readPage({ snapshot: "aria" });
    const ref = (s: PageSnapshot, name: string) => s.elements.find((e) => e.name === name)?.ref;
    expect(ref(b, "Add to basket")).toBe(ref(a, "Add to basket"));
    expect(ref(b, "Late button")).toBeTruthy();
    await page.context().close();
  });

  real("falls back to the DOM snapshot on a backend without aria snapshots", async () => {
    const page = await freshPage();
    const dp = createPlaywrightDriverPage(page);
    delete dp.ariaSnapshot;
    const snap = await createDriver(dp).readPage({ snapshot: "aria" });
    expect(snap.mode).toBeUndefined();
    expect(snap.markdown).toContain("Place an order");
    expect(snap.elements.some((e) => e.selector?.startsWith("[data-hc-ref"))).toBe(true);
    await page.context().close();
  });

  real("the loop sends aria snapshots (wrapped as untrusted) when config.snapshot is aria", async () => {
    const page = await freshPage();
    const driver = createDriver(createPlaywrightDriverPage(page));
    const seen: AgentMessage[][] = [];
    const queue: AssistantTurn[] = [
      { text: "", toolCalls: [{ id: "r1", name: "read_page", input: {} }], stopReason: "tool_use", usdCost: 0 },
      { text: "", toolCalls: [{ id: "f1", name: "finish", input: { data: { ok: true } } }], stopReason: "tool_use", usdCost: 0 },
    ];
    const model: AgentModel = {
      async step(messages: AgentMessage[], _tools: ToolSpec[]) { seen.push(messages.slice()); return queue.shift()!; },
    };
    const guard = { allowDomains: ["127.0.0.1"], allowActions: [...ALL_TOOL_TYPES], maxSteps: 5, maxUsd: 1, timeoutMs: 30_000 };
    const result = await runAgent({ goal: "read", startUrl: base, guard, snapshot: "aria" }, { model, driver, guard: createGuard(guard) });
    expect(result.stoppedReason).toBe("finished");
    const last = JSON.stringify(seen[1]);
    expect(last).toContain("ARIA SNAPSHOT");
    expect(last).toContain("untrusted_page_content");
    expect(last).not.toContain("ELEMENTS:");
    // finalMarkdown stays page markdown.
    expect(result.finalMarkdown).toContain("Place an order");
    await page.context().close();
  });
});
