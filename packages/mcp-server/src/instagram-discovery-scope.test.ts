import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerDeps } from "./index.js";
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { createRestFacade } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

const external = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@hypercrawl/platforms", async (original) => ({
  ...(await original<typeof import("@hypercrawl/platforms")>()),
  platformFetch: external.fetch,
}));

const deps = {
  tenantId: "process-default", version: "test",
  registry: { recordRequest: async () => undefined },
  fetchHtml: async () => "",
} as unknown as ServerDeps;
const rest = buildRestFacadeDeps(deps, {
  resolveTenant: async (key) => key === "hc_crawl"
    ? { tenantId: "A", permissions: ["crawl"] }
    : key === "hc_A" || key === "hc_B"
      ? { tenantId: key.slice(3), permissions: ["instagram"] }
      : null,
});
let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(createRestFacade(rest));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test listener");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); });
beforeEach(() => {
  external.fetch.mockReset();
  external.fetch.mockImplementation(async () => {
    await Promise.resolve();
    return { kind: "profile", engine: "native", costUsd: 0, records: [
      { id: "12345", fields: { username: "sample", followerCount: 1200, postCount: 34, tenantSeen: currentTenant() } },
    ] };
  });
});
async function post(referenceUrl: string, key: string = "hc_A") {
  return fetch(`${base}/v1/instagram/discover`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ referenceUrl }),
  });
}
const invalid = [
  "https://www.linkedin.com/in/sample/", "https://www.facebook.com/sample/",
  "https://www.reddit.com/user/sample/", "https://instagram.com.evil.example/sample/",
  "https://instagram.com@evil.example/sample/", "https://user@instagram.com/sample/",
  "ftp://instagram.com/sample/", "https://www.instagram.com/p/shortcode/",
  "https://www.instagram.com/reel/shortcode/", "https://www.instagram.com/explore/",
  "https://www.instagram.com/", "https://www.instagram.com/" + "a".repeat(31), "invalid",
];

describe("Instagram discovery platform admission", () => {
  it.each(invalid)("rejects %s at the HTTP boundary without dispatch", async (url) => {
    const response = await post(url);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "referenceUrl must be an Instagram profile URL" });
    expect(external.fetch).not.toHaveBeenCalled();
  });

  it.each(invalid)("rejects %s through the direct operation adapter", async (url) => {
    await expect(rest.instagramDiscover(url, { searchTerms: [], limit: 25 }))
      .rejects.toThrow("referenceUrl must be an Instagram profile URL");
    expect(external.fetch).not.toHaveBeenCalled();
  });

  it.each(["URL object", "boxed string", "mutable object"])("rejects a %s without coercion", async (kind) => {
    const coerce = vi.fn()
      .mockReturnValueOnce("https://www.instagram.com/sample/")
      .mockReturnValue("https://www.linkedin.com/in/sample/");
    const value = kind === "URL object" ? new URL("https://www.instagram.com/sample/")
      : kind === "boxed string" ? new String("https://www.instagram.com/sample/")
      : {};
    Object.defineProperty(value, "toString", { value: coerce });
    await expect(rest.instagramDiscover(value as unknown as string, { searchTerms: [], limit: 25 }))
      .rejects.toThrow("referenceUrl must be an Instagram profile URL");
    expect(coerce).not.toHaveBeenCalled();
    expect(external.fetch).not.toHaveBeenCalled();
  });

  it("preserves the EngageMate profile shape and tenant context for parallel callers", async () => {
    const responses = await Promise.all([post("https://www.instagram.com/sample/", "hc_A"), post("http://instagram.com/sample/", "hc_B")]);
    const bodies = await Promise.all(responses.map(async (response) => { expect(response.status).toBe(200); return await response.json() as { profile: Record<string, unknown>; candidates: unknown[] }; }));
    expect(bodies.map((body) => body.profile.tenantSeen)).toEqual(["A", "B"]);
    for (const body of bodies) {
      expect(body.profile).toMatchObject({ id: "12345", username: "sample", followersCount: 1200, followers: 1200, postsCount: 34, posts: 34 });
      expect(body.candidates).toEqual([]);
    }
    expect(currentTenant()).toBeUndefined();
    expect(external.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["hc_crawl", "hc_bad"])("preserves authentication and route scope for %s", async (key) => {
    const response = await post("https://www.instagram.com/sample/", key);
    expect(response.status).toBe(key === "hc_crawl" ? 403 : 401);
    expect(external.fetch).not.toHaveBeenCalled();
  });
});
