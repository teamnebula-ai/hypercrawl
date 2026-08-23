import { describe, it, expect, vi } from "vitest";
import { runApifyActor, bridgeFetch, BRIDGE_ADAPTERS } from "./bridge.js";
import { checkResultShape } from "./conformance.js";
import type { PlatformContext } from "./types.js";

function fakeFetch(items: unknown, ok = true): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(items), { status: ok ? 200 : 500 })) as unknown as typeof fetch;
}

describe("runApifyActor", () => {
  it("posts to the run-sync-get-dataset-items endpoint and returns items", async () => {
    const f = fakeFetch([{ id: "1" }]);
    const items = await runApifyActor("owner~act", { a: 1 }, "tok", f);
    expect(items).toEqual([{ id: "1" }]);
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect(url).toContain("/acts/owner~act/run-sync-get-dataset-items");
    expect(url).toContain("token=tok");
    expect(init.method).toBe("POST");
  });
  it("returns null on a non-OK response", async () => {
    expect(await runApifyActor("a~b", {}, "t", fakeFetch([], false))).toBeNull();
  });
});

describe("bridgeFetch gating", () => {
  it("null without an apify token", async () => {
    const r = await bridgeFetch("tiktok", { capability: "posts", input: { username: "x" } }, {} as PlatformContext);
    expect(r).toBeNull();
  });
  it("null for a platform with no adapter", async () => {
    const ctx = { apifyToken: "t", fetch: fakeFetch([{ id: "1" }]) } as unknown as PlatformContext;
    expect(await bridgeFetch("nosuch", { capability: "posts", input: { username: "x" } }, ctx)).toBeNull();
  });
  it("null when no target handle is resolvable", async () => {
    const ctx = { apifyToken: "t", fetch: fakeFetch([{ id: "1" }]) } as unknown as PlatformContext;
    expect(await bridgeFetch("tiktok", { capability: "posts" }, ctx)).toBeNull();
  });
  it("null when the actor returns nothing", async () => {
    const ctx = { apifyToken: "t", fetch: fakeFetch([]) } as unknown as PlatformContext;
    expect(await bridgeFetch("tiktok", { capability: "posts", input: { username: "x" } }, ctx)).toBeNull();
  });
});

describe("bridgeFetch tiktok adapter", () => {
  const ITEMS = [
    {
      id: "111",
      text: "hello #hi",
      createTimeISO: "2023-11-14T22:13:20.000Z",
      webVideoUrl: "https://www.tiktok.com/@alice/video/111",
      authorMeta: { name: "alice" },
      playCount: 100,
      diggCount: 10,
      commentCount: 2,
      shareCount: 1,
    },
    { text: "no id -> dropped" },
  ];
  it("maps items to conformant records, engine apify:<actor>, honors limit", async () => {
    const ctx = { apifyToken: "t", fetch: fakeFetch(ITEMS) } as unknown as PlatformContext;
    const r = await bridgeFetch("tiktok", { capability: "posts", input: { username: "alice" }, limit: 5 }, ctx);
    expect(r).not.toBeNull();
    expect(r!.engine).toBe("apify:clockworks~tiktok-scraper");
    expect(r!.kind).toBe("posts");
    expect(r!.records).toHaveLength(1);
    expect(r!.records[0]!.id).toBe("111");
    expect(r!.records[0]!.url).toBe("https://www.tiktok.com/@alice/video/111");
    expect((r!.records[0]!.fields.stats as { playCount: number }).playCount).toBe(100);
    expect(r!.records[0]!.fields.desc).toBe("hello #hi");
    expect(r!.records[0]!.createdAt).toBe("2023-11-14T22:13:20.000Z");
    expect(checkResultShape(r!)).toEqual([]);
  });
});

describe("bridge adapters map representative shapes", () => {
  it("instagram", () => {
    const recs = BRIDGE_ADAPTERS.instagram!.map([
      { id: "ig1", shortCode: "ABC", caption: "hi", timestamp: "2023-11-14T00:00:00Z", likesCount: 5, commentsCount: 1, type: "Video" },
    ]);
    expect(recs[0]!.id).toBe("ig1");
    expect(recs[0]!.url).toBe("https://www.instagram.com/p/ABC/");
    expect(recs[0]!.fields.likeCount).toBe(5);
    expect(recs[0]!.fields.isVideo).toBe(true);
  });
  it("x", () => {
    const recs = BRIDGE_ADAPTERS.x!.map([
      { id: "222", text: "tw", createdAt: "2023-11-14T00:00:00Z", likeCount: 9, retweetCount: 3, author: { userName: "bob" } },
    ]);
    expect(recs[0]!.id).toBe("222");
    expect(recs[0]!.url).toBe("https://x.com/bob/status/222");
    expect(recs[0]!.fields.favoriteCount).toBe(9);
  });
  it("facebook", () => {
    const recs = BRIDGE_ADAPTERS.facebook!.map([
      { postId: "333", message: "fb", time: "2023-11-14T00:00:00Z", likes: 12, comments: 4, shares: 2, url: "https://www.facebook.com/NASA/posts/333" },
    ]);
    expect(recs[0]!.id).toBe("333");
    expect(recs[0]!.fields.text).toBe("fb");
    expect(recs[0]!.fields.reactionCount).toBe(12);
  });
});
