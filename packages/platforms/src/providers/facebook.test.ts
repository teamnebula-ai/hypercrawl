import { describe, it, expect, vi } from "vitest";
import {
  classifyFacebook,
  collectStories,
  mapStory,
  mapFeed,
  findPageNode,
  mapFbProfile,
  facebookProvider,
} from "./facebook.js";
import { checkProviderShape, checkResultShape } from "../test-helpers/conformance.js";
import type { PlatformContext } from "../types.js";

/** A graphql feed payload: nested edges -> story nodes, wrapped a couple ways. */
const FEED = {
  data: {
    node: {
      timeline_list_feed_units: {
        edges: [
          {
            node: {
              __typename: "Story",
              post_id: "111",
              creation_time: 1_700_000_000,
              message: { text: "hello from nasa" },
              actors: [{ __typename: "Page", name: "NASA", id: "p1" }],
              wwwURL: "https://www.facebook.com/NASA/posts/111",
              feedback: {
                reaction_count: { count: 100 },
                comment_rendering_instance: { comments: { total_count: 7 } },
                share_count: { count: 3 },
              },
            },
          },
          {
            node: {
              post_id: "222",
              creation_time: 1_700_000_500,
              message: { text: "second" },
              feedback: {
                reactors: { count: 5 },
                comments_count_summary_renderer: { feedback: { comment_count: { total_count: 2 } } },
              },
            },
          },
          { node: { cursor: "abc" } }, // not a story -> ignored
        ],
      },
    },
  },
};

/** A page profile payload. */
const PAGE = {
  data: {
    page: {
      __typename: "Page",
      id: "p1",
      name: "NASA",
      url: "https://www.facebook.com/NASA",
      category_name: "Government organization",
      fan_count: 500000,
    },
  },
};

describe("classifyFacebook", () => {
  it("classifies page, numeric-id, and post URLs", () => {
    expect(classifyFacebook("https://www.facebook.com/NASA")).toEqual({ kind: "profile", slug: "NASA" });
    expect(classifyFacebook("https://facebook.com/profile.php?id=123")).toEqual({
      kind: "profileId",
      id: "123",
    });
    expect(classifyFacebook("https://www.facebook.com/NASA/posts/111")).toEqual({
      kind: "post",
      slug: "NASA",
      postId: "111",
    });
  });
  it("rejects reserved paths and non-fb hosts", () => {
    expect(classifyFacebook("https://www.facebook.com/watch")).toBeNull();
    expect(classifyFacebook("https://www.facebook.com/groups/x")).toBeNull();
    expect(classifyFacebook("https://example.com/NASA")).toBeNull();
  });
});

describe("collectStories / mapStory / mapFeed", () => {
  it("collects stories across edges and wrappers", () => {
    expect(collectStories(FEED).map((s) => s.post_id)).toEqual(["111", "222"]);
  });
  it("maps a story with counts, permalink, ISO createdAt", () => {
    const rec = mapStory(collectStories(FEED)[0]!)!;
    expect(rec.id).toBe("111");
    expect(rec.url).toBe("https://www.facebook.com/NASA/posts/111");
    expect(rec.fields.text).toBe("hello from nasa");
    expect(rec.fields.actorName).toBe("NASA");
    expect(rec.fields.reactionCount).toBe(100);
    expect(rec.fields.commentCount).toBe(7);
    expect(rec.fields.shareCount).toBe(3);
    expect(rec.createdAt).toBe(new Date(1_700_000_000 * 1000).toISOString());
  });
  it("extracts alternate feedback shapes on the second story", () => {
    const rec = mapStory(collectStories(FEED)[1]!)!;
    expect(rec.fields.reactionCount).toBe(5);
    expect(rec.fields.commentCount).toBe(2);
  });
  it("maps a whole feed honoring a limit", () => {
    expect(mapFeed(FEED)).toHaveLength(2);
    expect(mapFeed(FEED, 1)).toHaveLength(1);
  });
  it("returns [] on a blocked/empty shape", () => {
    expect(mapFeed(null)).toEqual([]);
    expect(mapFeed({})).toEqual([]);
  });
});

describe("findPageNode / mapFbProfile", () => {
  it("finds and maps the page with fan count", () => {
    const recs = mapFbProfile(PAGE);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("p1");
    expect(recs[0]!.url).toBe("https://www.facebook.com/NASA");
    expect(recs[0]!.fields.fanCount).toBe(500000);
  });
  it("returns [] when no page node present", () => {
    expect(mapFbProfile({ data: {} })).toEqual([]);
    expect(findPageNode({ nope: true })).toBeNull();
  });

  it("does NOT accept a feed story's actor stub as a profile", () => {
    // A story actor is `{__typename:"Page", name}` with no fan/follower/category —
    // it must not be returned as a profile (that shipped a name-only stub).
    const feed = { data: { node: { timeline: { edges: [{ node: { actors: [{ __typename: "Page", name: "NASA", id: "p1" }] } }] } } } };
    expect(findPageNode(feed)).toBeNull();
    expect(mapFbProfile(feed)).toEqual([]);
  });
});

describe("facebookProvider", () => {
  it("passes conformance and matches fb URLs", () => {
    expect(checkProviderShape(facebookProvider)).toEqual([]);
    expect(facebookProvider.matches("https://www.facebook.com/NASA")).toBe(true);
    expect(facebookProvider.matches("https://reddit.com/r/x")).toBe(false);
    expect(facebookProvider.capabilityForUrl!("https://www.facebook.com/NASA")).toBe("posts");
    expect(facebookProvider.capabilityForUrl!("https://www.facebook.com/watch")).toBeNull();
  });

  it("returns null (INAPPLICABLE) when no browser seam is configured", async () => {
    const r = await facebookProvider.fetch(
      { capability: "posts", url: "https://www.facebook.com/NASA" },
      {} as PlatformContext,
    );
    expect(r).toBeNull();
  });

  it("Path B: paginated capture collects feed pages, deduped", async () => {
    const page2 = {
      data: { feed: { edges: [{ node: { post_id: "333", message: { text: "p2" }, feedback: {} } },
        { node: { post_id: "111", message: { text: "dup" }, feedback: {} } }] } },
    };
    const browserCaptureAll = vi.fn(async (u: string, marker: string) => {
      expect(u).toBe("https://www.facebook.com/NASA");
      expect(marker).toBe("/api/graphql/");
      return [FEED, page2];
    });
    const r = await facebookProvider.fetch(
      { capability: "posts", url: "https://www.facebook.com/NASA" },
      { browserCaptureAll } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records.map((x) => x.id)).toEqual(["111", "222", "333"]);
    expect(checkResultShape(r!)).toEqual([]);
  });

  it("Path B: single-shot profile capture", async () => {
    const browserCapture = vi.fn(async () => PAGE);
    const r = await facebookProvider.fetch(
      { capability: "profile", input: { slug: "NASA" } },
      { browserCapture } as unknown as PlatformContext,
    );
    expect(r!.records[0]!.fields.name).toBe("NASA");
  });
});
