/**
 * hypercrawl_crawl answers within its page budget (HYPERCRAWL_PAGE_BUDGET_MS) even when the
 * work after the fetch hangs. The Ugmonk product page took 65.8 s against a 30 s budget: its hero
 * <video> sent the crawl into frame capture, which ran outside the page deadline. Here the frame
 * browser never opens at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const frames = vi.hoisted(() => ({ browser: "never" as "never" | "works" }));

vi.mock("@hypercrawl/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hypercrawl/core")>()),
  // The frame-capture browser: never comes up, unless a test says it works.
  withDrivablePage: () =>
    frames.browser === "never"
      ? new Promise(() => {})
      : Promise.resolve({
          page: {
            goto: async () => undefined,
            evaluate: async () => 0,
            locator: () => ({ first: () => ({ screenshot: async () => Buffer.from("png") }) }),
            screenshot: async () => Buffer.from("png"),
          },
          close: async () => undefined,
        }),
}));

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

const PARA = "Twelve fine art photography prints above a photo calendar grid, printed on heavy matte stock. ";
const PRODUCT =
  `<!doctype html><html><head><title>Calendar prints</title></head><body><main>` +
  `<video playsinline autoplay loop muted class="hero__media" src="https://cdn.example.com/hero.mp4"></video>` +
  `<h1>Calendar prints</h1>` + Array.from({ length: 6 }, (_, i) => `<p>${PARA}${i}</p>`).join("") +
  `</main></body></html>`;

afterEach(() => {
  vi.unstubAllEnvs();
  frames.browser = "never";
});

/** A shell with nothing but a player: EMPTY unless video enrichment rescues it (#230). */
const SHELL = `<!doctype html><html><head><title>t</title></head><body><video src="https://cdn.example.com/talk.mp4"></video></body></html>`;

async function crawl(fetchHtml: () => Promise<string>) {
  const server = createServer({
    version: "test",
    tenantId: "t",
    registry: { recordRequest: async () => undefined } as never,
    fetchHtml,
  } as never);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const started = Date.now();
  const r = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://talks.example.com/t" } });
  const took = Date.now() - started;
  await Promise.all([client.close(), server.close()]);
  return { r, took, text: (r.content as Array<{ type: string; text?: string }>)[0]!.text ?? "" };
}

describe("hypercrawl_crawl page budget", () => {
  it("returns the page by its budget when video frame capture never finishes", async () => {
    vi.stubEnv("HYPERCRAWL_PAGE_BUDGET_MS", "2000");
    const server = createServer({
      version: "test",
      tenantId: "t",
      registry: { recordRequest: async () => undefined } as never,
      fetchHtml: async () => PRODUCT,
    } as never);
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const started = Date.now();
    const r = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://shop.example.com/products/p" } });
    const took = Date.now() - started;
    const text = ((r.content as Array<{ type: string; text?: string }>)[0]!.text ?? "");
    expect(r.isError).not.toBe(true);
    expect(text).toContain("Calendar prints");
    expect(took).toBeLessThan(3_500);
    await Promise.all([client.close(), server.close()]);
  }, 20_000);

  // Enrichment gets what is left of the page budget, not its own 15 s. The budget is the ceiling:
  // when the fetch has used it, an EMPTY shell is not rescued by frames, it is answered as EMPTY
  // by the budget. When there is time, the rescue still works.
  it("an EMPTY shell whose fetch used the budget is answered as EMPTY by the budget, not held for frames", async () => {
    vi.stubEnv("HYPERCRAWL_PAGE_BUDGET_MS", "2000");
    const { r, took, text } = await crawl(async () => {
      await new Promise((res) => setTimeout(res, 1_700));
      return SHELL;
    });
    expect(took).toBeLessThan(3_500);
    expect(r.isError).toBe(true);
    expect(text).toContain("EMPTY");
  }, 20_000);

  it("an EMPTY shell is still rescued by frames when the budget leaves time for them", async () => {
    vi.stubEnv("HYPERCRAWL_PAGE_BUDGET_MS", "10000");
    frames.browser = "works";
    const { r, took } = await crawl(async () => SHELL);
    expect(took).toBeLessThan(10_000);
    expect(r.isError).not.toBe(true);
    expect((r.content as Array<{ type: string }>).some((b) => b.type === "image")).toBe(true);
  }, 20_000);
});
