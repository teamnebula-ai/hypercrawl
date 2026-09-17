import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./run-wiring.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run-wiring.js")>();
  return {
    ...actual,
    buildRunStores: vi.fn(() => ({})),
    startRunWorkers: vi.fn(() => ({ stop: () => {} })),
  };
});

const { createServer } = await import("./index.js");
const { startRunWorkers } = await import("./run-wiring.js");

/**
 * The HTTP transport calls createServer once per MCP request. The run workers
 * poll Postgres on intervals, so they must start once for the process, not once
 * per request.
 */
describe("run workers", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgres://unused.invalid/hypercrawl");
    vi.stubEnv("HYPERCRAWL_RUN_WORKERS", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("start once no matter how many servers the process builds", () => {
    const deps = {
      version: "test",
      tenantId: "local",
      registry: {} as never,
      fetchHtml: async () => "<html></html>",
    };

    createServer(deps);
    createServer(deps);
    createServer(deps);

    expect(startRunWorkers).toHaveBeenCalledTimes(1);
  });
});
