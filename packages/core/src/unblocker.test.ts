import { describe, it, expect, vi } from "vitest";
import { unblockerFetch } from "./unblocker.js";

const okHtml = (body: string): Response =>
  ({ ok: true, status: 200, text: async () => body }) as unknown as Response;

describe("unblockerFetch", () => {
  it("is inert (returns null) when no api key is configured", async () => {
    const fetchImpl = vi.fn();
    const r = await unblockerFetch("https://x.com", { provider: "scrapingbee", fetch: fetchImpl });
    expect(r).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("builds a ScrapingBee request and returns the raw HTML body", async () => {
    const fetchImpl = vi.fn(async (_u: string) => okHtml("<html><h1>via bee</h1></html>"));
    const r = await unblockerFetch("https://target.com/page", {
      provider: "scrapingbee",
      apiKey: "BEEKEY",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBe("<html><h1>via bee</h1></html>");
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("app.scrapingbee.com");
    expect(calledUrl).toContain("api_key=BEEKEY");
    expect(calledUrl).toContain(encodeURIComponent("https://target.com/page"));
    expect(calledUrl).toContain("render_js=true");
  });

  it("defaults to ScrapingBee when no provider is set (api key alone activates the tier)", async () => {
    const fetchImpl = vi.fn(async (_u: string) => okHtml("<html><h1>default bee</h1></html>"));
    const r = await unblockerFetch("https://target.com", {
      apiKey: "ONLYKEY",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBe("<html><h1>default bee</h1></html>");
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("app.scrapingbee.com");
    expect(calledUrl).toContain("api_key=ONLYKEY");
  });

  it("unwraps the Oxylabs JSON envelope to HTML", async () => {
    const fetchImpl = vi.fn(async (_u: string) =>
      okHtml(JSON.stringify({ results: [{ content: "<html><h1>via oxy</h1></html>" }] })),
    );
    const r = await unblockerFetch("https://target.com", {
      provider: "oxylabs",
      apiKey: "user:pass",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBe("<html><h1>via oxy</h1></html>");
  });

  it("builds a Bright Data request with zone, Bearer auth, and data_format:markdown", async () => {
    const fetchImpl = vi.fn(async (_u: string, _init?: RequestInit) =>
      okHtml("# About Kennametal\n\nTooling for every crew."),
    );
    const r = await unblockerFetch("https://target.com/page", {
      provider: "brightdata",
      apiKey: "BRDTOKEN",
      zone: "hypercrawl_unlocker",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toContain("<title>About Kennametal</title>");
    expect(r).toContain("<article>");
    expect(r).toContain("Tooling for every crew.");
    const [calledUrl, init] = fetchImpl.mock.calls[0]! as [string, RequestInit];
    expect(calledUrl).toBe("https://api.brightdata.com/request");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer BRDTOKEN");
    expect(JSON.parse(init.body as string)).toEqual({
      zone: "hypercrawl_unlocker",
      url: "https://target.com/page",
      format: "raw",
      data_format: "markdown",
    });
  });

  it("passes Bright Data HTML bodies through without re-wrapping", async () => {
    const fetchImpl = vi.fn(async () => okHtml("<html><h1>via brd</h1></html>"));
    const r = await unblockerFetch("https://target.com/page", {
      provider: "brightdata",
      apiKey: "BRDTOKEN",
      zone: "hypercrawl_unlocker",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBe("<html><h1>via brd</h1></html>");
  });

  it("is inert (null) for Bright Data when no zone is configured", async () => {
    const fetchImpl = vi.fn();
    const r = await unblockerFetch("https://target.com", {
      provider: "brightdata",
      apiKey: "BRDTOKEN",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("interpolates a generic endpoint template with {url} and {key}", async () => {
    const fetchImpl = vi.fn(async (_u: string) => okHtml("<html>generic</html>"));
    const r = await unblockerFetch("https://t.com/a?b=1", {
      provider: "generic",
      apiKey: "K123",
      endpoint: "https://unblock.example.com/get?key={key}&url={url}",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBe("<html>generic</html>");
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("key=K123");
    expect(calledUrl).toContain(encodeURIComponent("https://t.com/a?b=1"));
  });

  it("returns null for the generic provider with no endpoint template", async () => {
    const fetchImpl = vi.fn();
    const r = await unblockerFetch("https://x.com", {
      provider: "generic",
      apiKey: "K",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns null (never throws) on a non-ok response", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 502, text: async () => "" }) as unknown as Response);
    const r = await unblockerFetch("https://x.com", {
      provider: "scrapingbee",
      apiKey: "K",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
  });

  it("returns null (never throws) when fetch rejects", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network down");
    });
    const r = await unblockerFetch("https://x.com", {
      provider: "scrapingbee",
      apiKey: "K",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
  });
});

describe("unblockerFetch timeout and error reporting (#230)", () => {
  it("aborts a provider request that outlives timeoutMs and reports it", async () => {
    const errors: string[] = [];
    const fetchImpl = vi.fn(
      (_u: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const started = Date.now();
    const r = await unblockerFetch("https://slow.test", {
      provider: "scrapingbee",
      apiKey: "k",
      fetch: fetchImpl as unknown as typeof fetch,
      timeoutMs: 30,
      onError: (e) => errors.push(e.message),
    });
    expect(r).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(errors).toEqual(["scrapingbee unblocker timeout after 30ms"]);
  });

  it("reports a non-2xx provider answer instead of failing silently", async () => {
    const errors: string[] = [];
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 502, text: async () => "" }) as unknown as Response);
    const r = await unblockerFetch("https://x.com", {
      provider: "scrapingbee",
      apiKey: "k",
      fetch: fetchImpl,
      onError: (e) => errors.push(e.message),
    });
    expect(r).toBeNull();
    expect(errors).toEqual(["scrapingbee unblocker returned HTTP 502"]);
  });
});
