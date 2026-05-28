import { describe, it, expect } from "vitest";
import { apifyFetchMarkdown } from "./apify.js";

function fakeFetch(status: number, body: unknown) {
  return async (_url: string, _init?: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Bad",
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  });
}

describe("apifyFetchMarkdown", () => {
  it("returns the first dataset item's markdown", async () => {
    const md = await apifyFetchMarkdown({
      url: "https://example.com",
      token: "tok",
      fetch: fakeFetch(200, [{ markdown: "# Hi" }, { markdown: "ignored" }]) as unknown as typeof fetch,
    });
    expect(md).toBe("# Hi");
  });

  it("falls back to text when markdown is absent", async () => {
    const md = await apifyFetchMarkdown({
      url: "https://example.com",
      token: "tok",
      fetch: fakeFetch(200, [{ text: "plain body" }]) as unknown as typeof fetch,
    });
    expect(md).toBe("plain body");
  });

  it("throws apify_failed on non-2xx", async () => {
    await expect(
      apifyFetchMarkdown({
        url: "https://example.com",
        token: "tok",
        fetch: fakeFetch(503, { error: "boom" }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/apify_failed/);
  });

  it("throws apify_empty when the dataset is empty", async () => {
    await expect(
      apifyFetchMarkdown({
        url: "https://example.com",
        token: "tok",
        fetch: fakeFetch(200, []) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/apify_empty/);
  });
});
