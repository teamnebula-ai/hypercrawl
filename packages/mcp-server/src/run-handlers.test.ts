import { describe, expect, it, vi } from "vitest";
import { RunHandlerError } from "@hypercrawl/registry";
import { buildRunHandlers, type RunHandlerDeps } from "./run-handlers.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

const context = { tenantId: "job-tenant", runId: "run" };
const url = "https://example.test/";
const fixture = (overrides: Partial<RunHandlerDeps> = {}): RunHandlerDeps => ({
  fetchHtml: async () => "<h1>Hello</h1><p>World</p>",
  runAcquire: async () => ({ blocked: false, costUsd: 0 }),
  ...overrides,
});

describe("per-job run handlers", () => {
  it.each(["crawl", "acquire"])("builds %s deps inside the job tenant instead of the first HTTP request", async (kind) => {
    const factory = vi.fn(() => {
      const captured = currentTenant();
      return fixture({
        fetchHtml: async () => `<p>${captured}</p>`,
        runAcquire: async () => ({ data: [{ tenant: captured }], blocked: false, costUsd: 0 }),
      });
    });
    const handlers = runWithTenant("first-http-request", () => buildRunHandlers(factory));
    expect(factory).not.toHaveBeenCalled();
    const result = await runWithTenant("another-http-request", () =>
      handlers[kind]!({ url, format: "html" }, context));
    expect(JSON.stringify(result.items)).toContain(context.tenantId);
    expect(JSON.stringify(result.items)).not.toContain("http-request");
    expect(factory).toHaveBeenCalledWith(context);
    expect(currentTenant()).toBeUndefined();
  });

  it("constructs fresh dependencies for concurrent jobs and preserves async tenant context", async () => {
    const constructed: string[] = [], entered: string[] = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const handlers = buildRunHandlers(async ({ tenantId }) => {
      constructed.push(`${currentTenant()}:${tenantId}`);
      await Promise.resolve();
      const captured = currentTenant();
      return fixture({ fetchHtml: async () => {
        entered.push(tenantId); if (entered.length === 2) release();
        await barrier;
        return `<p>${captured}:${currentTenant()}</p>`;
      } });
    });
    await runWithTenant("parent", async () => {
      const jobs = await Promise.all(["A", "B"].map((tenantId) => handlers.crawl!({ url, format: "html" }, { tenantId, runId: tenantId })));
      expect(jobs.map((job) => job.items)).toEqual([
        [{ url, html: "<p>A:A</p>" }], [{ url, html: "<p>B:B</p>" }],
      ]);
      expect(currentTenant()).toBe("parent");
    });
    expect(constructed).toEqual(["A:A", "B:B"]);
    expect(currentTenant()).toBeUndefined();
  });

  it("converts crawl HTML to markdown by default and retains HTML when requested", async () => {
    const fetchHtml = vi.fn(fixture().fetchHtml), handlers = buildRunHandlers(() => fixture({ fetchHtml }));
    const markdown = await handlers.crawl!({ url }, context);
    expect(markdown.items).toEqual([{ url, markdown: expect.stringContaining("Hello") }]);
    expect(JSON.stringify(markdown.items)).toContain("World");
    expect(await handlers.crawl!({ url, format: "html" }, context)).toEqual({ items: [{ url, html: "<h1>Hello</h1><p>World</p>" }] });
    expect(fetchHtml).toHaveBeenNthCalledWith(1, url);
    expect(fetchHtml).toHaveBeenNthCalledWith(2, url);
  });

  it.each([
    { data: [{ a: 1 }, { a: 2 }], expected: [{ a: 1 }, { a: 2 }] },
    { data: { only: true }, expected: [{ only: true }] },
    { data: 0, expected: [0] },
    { data: false, expected: [false] },
    { data: null, markdown: "fallback", expected: [{ url, markdown: "fallback" }] },
    { expected: [] },
  ])("normalizes acquire results and keeps billed cost: $data", async ({ data, markdown, expected }) => {
    const runAcquire = vi.fn(async () => ({ data, markdown, blocked: false, costUsd: 0.03 }));
    const handlers = buildRunHandlers(() => fixture({ runAcquire }));
    expect(await handlers.acquire!({ url }, context)).toEqual({ items: expected, costUsd: 0.03 });
    expect(runAcquire).toHaveBeenCalledWith(url);
  });

  it("fails a blocked acquire with its billed cost", async () => {
    const handlers = buildRunHandlers(() => fixture({ runAcquire: async () => ({ blocked: true, reason: "authwall", costUsd: 0.1 }) }));
    const failure = await handlers.acquire!({ url }, context).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RunHandlerError);
    expect(failure).toMatchObject({ message: expect.stringContaining("authwall"), costUsd: 0.1 });
  });

  it.each([undefined, null, {}, { url: "" }, { url: 42 }])("rejects missing URLs before building dependencies: %j", async (input) => {
    const factory = vi.fn(() => fixture()), handlers = buildRunHandlers(factory);
    for (const kind of ["crawl", "acquire"]) await expect(handlers[kind]!(input, context)).rejects.toThrow("url");
    expect(factory).not.toHaveBeenCalled();
  });

  it("rejects an empty job tenant before dependency construction", async () => {
    const factory = vi.fn(() => fixture()), handlers = buildRunHandlers(factory);
    await expect(handlers.crawl!({ url }, { tenantId: " ", runId: "run" })).rejects.toThrow("tenant");
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(["factory", "fetch", "acquire"])("restores the surrounding tenant after a %s rejection", async (phase) => {
    const failure = new Error("fixture-dependency-failure");
    const handlers = buildRunHandlers(async () => {
      if (phase === "factory") throw failure;
      return fixture({ fetchHtml: async () => { throw failure; }, runAcquire: async () => { throw failure; } });
    });
    await runWithTenant("parent", async () => {
      await expect(handlers[phase === "acquire" ? "acquire" : "crawl"]!({ url }, context)).rejects.toBe(failure);
      expect(currentTenant()).toBe("parent");
    });
    expect(currentTenant()).toBeUndefined();
  });
});
