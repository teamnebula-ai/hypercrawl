import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchOptions } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { buildServeOptions, doctor, toolsCmd, generateCmd, extractCmd, cookiesSyncCmd, crawlCmd } from "./commands.js";
import { authSave } from "./session.js";

const dir = mkdtempSync(join(tmpdir(), "hc-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("doctor", () => {
  it("reports node + data dir + anthropic key status", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: join(dir, "d1"), ANTHROPIC_API_KEY: "sk-x" });
    expect(out).toContain("Node");
    expect(out).toContain(join(dir, "d1"));
    expect(out).toContain("Anthropic key: present");
  });
  it("flags a missing anthropic key", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: join(dir, "d2") });
    expect(out).toContain("Anthropic key: MISSING");
  });
});

describe("toolsCmd", () => {
  it("reports an empty registry on a fresh data dir", () => {
    const out = toolsCmd({ HYPERCRAWL_DATA_DIR: join(dir, "d3") }, undefined);
    expect(out).toContain("No tools");
  });
});

const cannedTools = JSON.stringify({
  tools: [{
    name: "x_titles",
    description: "Extract h1 titles.",
    inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: {
      domain: "x.com", url_pattern: "x.com/",
      type: "extract", version: 1, generated_at: "2026-05-27T00:00:00.000Z",
      selectors: { titles: { primary: { method: "by_context", selector: "h1", confidence: 0.9 }, fallbacks: [] } },
    },
  }],
});

describe("generateCmd", () => {
  it("writes a generated template to the registry (DI llm + fetchHtml)", async () => {
    const dataDir = join(dir, "gen1");
    const out = await generateCmd(
      { HYPERCRAWL_DATA_DIR: dataDir },
      "https://x.com/",
      { llm: { complete: async () => cannedTools }, fetchHtml: async () => "<h1>hi</h1>" },
    );
    expect(out).toContain("x_titles");
    expect(toolsCmd({ HYPERCRAWL_DATA_DIR: dataDir }, undefined)).toContain("x_titles");
  });
  it("reports a clear missing-key message when no Anthropic key and no llm injected", async () => {
    const out = await generateCmd({ HYPERCRAWL_DATA_DIR: join(dir, "gen2") }, "https://x.com/");
    expect(out).toContain("ANTHROPIC_API_KEY");
  });
});

describe("extractCmd", () => {
  it("runs an extract tool against fetched HTML (DI fetchHtml)", async () => {
    const dataDir = join(dir, "ex1");
    const reg = new Registry(openDb(join(dataDir, "registry.db")));
    reg.upsert({
      domain: "x.com",
      url_pattern: "x.com/",
      template_version: "1.0.0",
      version: 1,
      hit_count: 0,
      created_at: "2026-05-27T00:00:00.000Z",
      updated_at: "2026-05-27T00:00:00.000Z",
      tools: [
        {
          name: "x_titles",
          description: "Extract h1 titles.",
          inputSchema: { type: "object", properties: {}, required: [] },
          _ghost_meta: {
            domain: "x.com",
            url_pattern: "x.com/",
            type: "extract",
            version: 1,
            generated_at: "2026-05-27T00:00:00.000Z",
            selectors: {
              titles: { primary: { method: "by_context", selector: "h1", confidence: 0.9 }, fallbacks: [] },
            },
          },
        },
      ],
    });
    const out = await extractCmd(
      { HYPERCRAWL_DATA_DIR: dataDir },
      "https://x.com/",
      "x.com",
      "x_titles",
      async () => "<h1>Hi</h1><h1>There</h1>",
    );
    expect(out).toContain("Hi");
    expect(out).toContain("There");
  });
  it("reports tool-not-found clearly", async () => {
    const out = await extractCmd(
      { HYPERCRAWL_DATA_DIR: join(dir, "ex2") },
      "https://x.com/",
      "x.com",
      "nope",
      async () => "",
    );
    expect(out).toContain("not found");
  });
});

describe("cookiesSyncCmd", () => {
  it("returns cookies as JSON via injected pullCookies", async () => {
    const out = await cookiesSyncCmd(
      { HYPERCRAWL_DATA_DIR: join(dir, "ck1") },
      "github.com",
      { pullCookies: async (d) => [{ name: "s", value: "v", domain: d, path: "/" }] },
    );
    expect(out).toContain("github.com");
    expect(out).toContain('"name": "s"');
  });
});

describe("crawlCmd", () => {
  const saveSession = (dataDir: string) =>
    authSave({ HYPERCRAWL_DATA_DIR: dataDir }, "example.com", {
      pullCookies: async () => [
        { name: "sid", value: "abc", domain: ".example.com", path: "/", httpOnly: true, secure: true },
      ],
    });

  it("passes a saved local session as storageState to the single-page fetcher", async () => {
    const dataDir = join(dir, "crawl-auth");
    await saveSession(dataDir);
    let seen: FetchOptions | undefined;
    await crawlCmd({ HYPERCRAWL_DATA_DIR: dataDir }, "https://example.com/page", "html", {
      fetchHtml: async (_u, o) => { seen = o; return "<html></html>"; },
    });
    expect(seen?.storageState).toBeDefined();
    expect((seen!.storageState!.cookies[0] as { name: string }).name).toBe("sid");
  });

  it("omits storageState when no session is saved for the host", async () => {
    const dataDir = join(dir, "crawl-noauth");
    let seen: FetchOptions | undefined;
    await crawlCmd({ HYPERCRAWL_DATA_DIR: dataDir }, "https://nope.example.org/", "html", {
      fetchHtml: async (_u, o) => { seen = o; return ""; },
    });
    expect(seen?.storageState).toBeUndefined();
  });

  it("matches a session saved without www when crawling the www host", async () => {
    const dataDir = join(dir, "crawl-www");
    await saveSession(dataDir);
    let seen: FetchOptions | undefined;
    await crawlCmd({ HYPERCRAWL_DATA_DIR: dataDir }, "https://www.example.com/", "html", {
      fetchHtml: async (_u, o) => { seen = o; return ""; },
    });
    expect(seen?.storageState).toBeDefined();
  });

  it("passes storageState to the paginated fetcher too", async () => {
    const dataDir = join(dir, "crawl-page");
    await saveSession(dataDir);
    let seen: (FetchOptions & { paginate?: { nextSelector: string } }) | undefined;
    await crawlCmd({ HYPERCRAWL_DATA_DIR: dataDir }, "https://example.com/", "html", {
      paginate: { nextSelector: "a.next" },
      fetchPages: async (_u, o) => { seen = o; return ["<p>1</p>"]; },
    });
    expect(seen?.storageState).toBeDefined();
    expect(seen?.paginate?.nextSelector).toBe("a.next");
  });
});

describe("buildServeOptions", () => {
  it("defaults to stdio transport", () => {
    expect(buildServeOptions({})).toEqual({ transport: "stdio", httpHost: "127.0.0.1", httpPort: 9967 });
  });
  it("honors --transport http and overrides", () => {
    expect(
      buildServeOptions({}, { transport: "http", httpPort: 8123, httpHost: "0.0.0.0" }),
    ).toEqual({ transport: "http", httpHost: "0.0.0.0", httpPort: 8123 });
  });
  it("derives httpPort from HYPERCRAWL_HTTP_PORT env when set", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "9000" }).httpPort).toBe(9000);
  });
  it("derives httpHost from HYPERCRAWL_HTTP_HOST env when set", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_HOST: "10.0.0.5" }).httpHost).toBe("10.0.0.5");
  });
});
