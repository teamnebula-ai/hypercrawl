import { describe, it, expect, vi } from "vitest";
import {
  classifyTiktok,
  mapItemList,
  mapUserDetail,
  extractSecUid,
  tiktokProvider,
} from "./tiktok.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";
import type { PlatformContext } from "../types.js";

const ITEM_LIST = {
  itemList: [
    {
      id: "7300000000000000001",
      desc: "hello world #foo #bar",
      createTime: 1_700_000_000,
      author: { id: "a1", uniqueId: "alice", nickname: "Alice", secUid: "SEC" },
      stats: { playCount: 100, diggCount: 10, commentCount: 2, shareCount: 1 },
      textExtra: [{ hashtagName: "foo" }, { hashtagName: "bar" }, { otherField: "x" }],
    },
    { id: "", desc: "dropped (no id)" },
  ],
  statusCode: 0,
};

const USER_DETAIL = {
  userInfo: {
    user: { id: "a1", uniqueId: "alice", nickname: "Alice", secUid: "SEC123" },
    stats: { followerCount: 500, videoCount: 42 },
  },
  statusCode: 0,
};

describe("classifyTiktok", () => {
  it("classifies a profile URL", () => {
    expect(classifyTiktok("https://www.tiktok.com/@alice")).toEqual({ kind: "profile", username: "alice" });
    expect(classifyTiktok("https://www.tiktok.com/@alice/")).toEqual({ kind: "profile", username: "alice" });
  });
  it("classifies a video URL", () => {
    expect(classifyTiktok("https://www.tiktok.com/@alice/video/7300000000000000001")).toEqual({
      kind: "video",
      username: "alice",
      videoId: "7300000000000000001",
    });
  });
  it("returns null for non-tiktok or unroutable shapes", () => {
    expect(classifyTiktok("https://example.com/@alice")).toBeNull();
    expect(classifyTiktok("https://www.tiktok.com/tag/foo")).toBeNull();
    expect(classifyTiktok("not a url")).toBeNull();
  });
});

describe("mapItemList (golden fixture)", () => {
  it("maps items to records, drops id-less items, surfaces hashtags + permalink + createdAt", () => {
    const recs = mapItemList(ITEM_LIST);
    expect(recs).toHaveLength(1);
    const r = recs[0]!;
    expect(r.id).toBe("7300000000000000001");
    expect(r.url).toBe("https://www.tiktok.com/@alice/video/7300000000000000001");
    expect(r.createdAt).toBe(new Date(1_700_000_000 * 1000).toISOString());
    expect(r.fields.hashtags).toEqual(["foo", "bar"]);
    expect((r.fields.stats as { playCount: number }).playCount).toBe(100);
    expect(r.fields.desc).toBe("hello world #foo #bar");
  });
  it("returns [] on a bad/blocked shape", () => {
    expect(mapItemList(null)).toEqual([]);
    expect(mapItemList({})).toEqual([]);
    expect(mapItemList({ itemList: "nope" })).toEqual([]);
  });
});

describe("mapUserDetail + extractSecUid", () => {
  it("maps a profile record", () => {
    const recs = mapUserDetail(USER_DETAIL);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("a1");
    expect(recs[0]!.url).toBe("https://www.tiktok.com/@alice");
    expect((recs[0]!.fields.stats as { followerCount: number }).followerCount).toBe(500);
  });
  it("extracts secUid, null when absent", () => {
    expect(extractSecUid(USER_DETAIL)).toBe("SEC123");
    expect(extractSecUid({})).toBeNull();
    expect(extractSecUid({ userInfo: { user: {} } })).toBeNull();
  });
});

describe("tiktokProvider", () => {
  it("passes provider conformance and matches tiktok URLs", () => {
    expect(checkProviderShape(tiktokProvider)).toEqual([]);
    expect(tiktokProvider.matches("https://www.tiktok.com/@alice")).toBe(true);
    expect(tiktokProvider.matches("https://reddit.com/r/x")).toBe(false);
    expect(tiktokProvider.capabilityForUrl!("https://www.tiktok.com/@alice/video/7300000000000000001")).toBe("posts");
    expect(tiktokProvider.capabilityForUrl!("https://www.tiktok.com/@alice")).toBe("posts");
  });

  it("returns null (INAPPLICABLE) when no signer is configured", async () => {
    const r = await tiktokProvider.fetch(
      { capability: "posts", url: "https://www.tiktok.com/@alice" },
      {} as PlatformContext,
    );
    expect(r).toBeNull();
  });

  it("does the two-step signed fetch (resolve secUid → item_list) and returns conformant posts", async () => {
    const sign = vi.fn(async (u: string) => `${u}&_signature=x&X-Bogus=y`);
    const fetchImpl = vi.fn(async (u: string | URL) => {
      const s = String(u);
      expect(s).toContain("_signature=x"); // proves the URL went through the signer
      if (s.includes("/api/user/detail/")) return new Response(JSON.stringify(USER_DETAIL), { status: 200 });
      if (s.includes("/api/post/item_list/")) return new Response(JSON.stringify(ITEM_LIST), { status: 200 });
      return new Response("no", { status: 404 });
    });
    const ctx: PlatformContext = { sign, fetch: fetchImpl as unknown as typeof fetch };

    const r = await tiktokProvider.fetch(
      { capability: "posts", url: "https://www.tiktok.com/@alice", limit: 5 },
      ctx,
    );
    expect(r).not.toBeNull();
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.id).toBe("7300000000000000001");
    expect(checkResultShape(r!)).toEqual([]);
    // user-detail (secUid) then item_list = two signed calls.
    expect(sign).toHaveBeenCalledTimes(2);
    // item_list carried the resolved secUid.
    expect(fetchImpl.mock.calls.some(([u]) => String(u).includes("secUid=SEC123"))).toBe(true);
  });

  it("posts fetch skips the secUid resolution when secUid is supplied directly", async () => {
    const sign = vi.fn(async (u: string) => `${u}&signed=1`);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(ITEM_LIST), { status: 200 }));
    const ctx: PlatformContext = { sign, fetch: fetchImpl as unknown as typeof fetch };
    const r = await tiktokProvider.fetch(
      { capability: "posts", input: { username: "alice", secUid: "SEC999" } },
      ctx,
    );
    expect(r!.records).toHaveLength(1);
    expect(sign).toHaveBeenCalledTimes(1); // no detail round-trip
  });

  it("Path B: uses ctx.browserCapture to get item_list (no signer, our own browser)", async () => {
    const browserCapture = vi.fn(async (navUrl: string, marker: string) => {
      expect(navUrl).toBe("https://www.tiktok.com/@alice");
      expect(marker).toBe("/api/post/item_list/");
      return ITEM_LIST;
    });
    const r = await tiktokProvider.fetch(
      { capability: "posts", url: "https://www.tiktok.com/@alice" },
      { browserCapture } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.id).toBe("7300000000000000001");
    expect(browserCapture).toHaveBeenCalledTimes(1);
  });

  it("bridge: falls back to Apify when native yields nothing and a token is set", async () => {
    const items = [
      {
        id: "999",
        text: "bridged",
        webVideoUrl: "https://www.tiktok.com/@alice/video/999",
        authorMeta: { name: "alice" },
        playCount: 7,
      },
    ];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(items), { status: 200 }));
    // No browser seam, no signer -> native yields nothing; apifyToken present -> bridge fires.
    const ctx = { apifyToken: "tok", fetch: fetchImpl as unknown as typeof fetch } as PlatformContext;
    const r = await tiktokProvider.fetch({ capability: "posts", url: "https://www.tiktok.com/@alice" }, ctx);
    expect(r).not.toBeNull();
    expect(r!.engine).toBe("apify:clockworks~tiktok-scraper");
    expect(r!.records[0]!.id).toBe("999");
    expect(checkResultShape(r!)).toEqual([]);
  });

  it("Path B falls through to the signed path when capture yields nothing", async () => {
    const browserCapture = vi.fn(async () => null);
    const sign = vi.fn(async (u: string) => `${u}&signed=1`);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(ITEM_LIST), { status: 200 }));
    const r = await tiktokProvider.fetch(
      { capability: "posts", input: { username: "alice", secUid: "SEC999" } },
      { browserCapture, sign, fetch: fetchImpl as unknown as typeof fetch },
    );
    expect(browserCapture).toHaveBeenCalledTimes(1);
    expect(r!.records).toHaveLength(1); // served by the signed fallback
    expect(sign).toHaveBeenCalled();
  });

  it("Path B paginated: browserCaptureAll collects multiple item_list pages, deduped", async () => {
    const PAGE1 = ITEM_LIST;
    const PAGE2 = {
      itemList: [
        { id: "7300000000000000009", desc: "p2", author: { uniqueId: "alice" } },
        { id: "7300000000000000001", desc: "dup of page1", author: { uniqueId: "alice" } },
      ],
      statusCode: 0,
    };
    const browserCaptureAll = vi.fn(async () => [PAGE1, PAGE2]);
    const r = await tiktokProvider.fetch(
      { capability: "posts", url: "https://www.tiktok.com/@alice" },
      { browserCaptureAll } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records).toHaveLength(2);
    expect(r!.records.map((x) => x.id)).toContain("7300000000000000009");
    expect(browserCaptureAll).toHaveBeenCalledTimes(1);
  });
});
