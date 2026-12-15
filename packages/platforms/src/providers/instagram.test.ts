import { describe, it, expect, vi } from "vitest";
import {
  classifyInstagram,
  normalizePost,
  mapUserTimeline,
  mapProfile,
  findUserObject,
  extractEmbeddedUser,
  instagramProvider,
  extractMetaCounts,
  parseCompactCount,
} from "./instagram.js";
import { checkProviderShape, checkResultShape } from "../test-helpers/conformance.js";
import type { PlatformContext } from "../types.js";

/** Classic GraphQL / web_profile_info `user` shape. */
const CLASSIC_USER = {
  id: "12345",
  username: "alice",
  full_name: "Alice A",
  biography: "hi there",
  is_verified: true,
  is_private: false,
  external_url: "https://alice.example",
  profile_pic_url: "https://cdn/pp.jpg",
  edge_followed_by: { count: 500 },
  edge_follow: { count: 42 },
  edge_owner_to_timeline_media: {
    count: 2,
    edges: [
      {
        node: {
          id: "post_1",
          shortcode: "ABC123",
          taken_at_timestamp: 1_700_000_000,
          is_video: false,
          display_url: "https://cdn/1.jpg",
          edge_media_to_caption: { edges: [{ node: { text: "first post #hi" } }] },
          edge_liked_by: { count: 100 },
          edge_media_to_comment: { count: 7 },
        },
      },
      { node: { shortcode: "" } }, // no id + no shortcode -> dropped
    ],
  },
};

/** Newer xdt REST-in-graphql node shape. */
const XDT_USER = {
  id: "999",
  username: "bob",
  biography: "b",
  edge_owner_to_timeline_media: {
    count: 1,
    edges: [
      {
        node: {
          pk: "333",
          code: "XYZ789",
          taken_at: 1_700_000_500,
          media_type: 2, // video
          like_count: 12,
          comment_count: 3,
          caption: { text: "reel caption" },
        },
      },
    ],
  },
};

describe("classifyInstagram", () => {
  it("classifies a profile URL and rejects reserved paths", () => {
    expect(classifyInstagram("https://www.instagram.com/alice/")).toEqual({
      kind: "profile",
      username: "alice",
    });
    expect(classifyInstagram("https://instagram.com/alice.b_c")).toEqual({
      kind: "profile",
      username: "alice.b_c",
    });
    expect(classifyInstagram("https://www.instagram.com/explore")).toBeNull();
    expect(classifyInstagram("https://www.instagram.com/accounts")).toBeNull();
  });
  it("classifies post/reel URLs", () => {
    expect(classifyInstagram("https://www.instagram.com/p/ABC123/")).toEqual({
      kind: "post",
      shortcode: "ABC123",
    });
    expect(classifyInstagram("https://www.instagram.com/reel/RRR/")).toEqual({
      kind: "post",
      shortcode: "RRR",
    });
  });
  it("returns null for non-instagram or unroutable shapes", () => {
    expect(classifyInstagram("https://example.com/alice")).toBeNull();
    expect(classifyInstagram("not a url")).toBeNull();
  });
});

describe("normalizePost (both shapes)", () => {
  it("normalizes a classic node", () => {
    const p = normalizePost(CLASSIC_USER.edge_owner_to_timeline_media.edges[0]!.node);
    expect(p).not.toBeNull();
    expect(p!.id).toBe("post_1");
    expect(p!.shortcode).toBe("ABC123");
    expect(p!.caption).toBe("first post #hi");
    expect(p!.likeCount).toBe(100);
    expect(p!.commentCount).toBe(7);
    expect(p!.isVideo).toBe(false);
    expect(p!.createdAt).toBe(new Date(1_700_000_000 * 1000).toISOString());
  });
  it("normalizes an xdt node (pk/code/like_count/media_type)", () => {
    const p = normalizePost(XDT_USER.edge_owner_to_timeline_media.edges[0]!.node);
    expect(p!.id).toBe("333");
    expect(p!.shortcode).toBe("XYZ789");
    expect(p!.caption).toBe("reel caption");
    expect(p!.likeCount).toBe(12);
    expect(p!.commentCount).toBe(3);
    expect(p!.isVideo).toBe(true);
  });
  it("returns null for an unusable node", () => {
    expect(normalizePost(null)).toBeNull();
    expect(normalizePost({})).toBeNull();
  });
});

describe("mapUserTimeline / mapProfile", () => {
  it("maps classic timeline to records, drops id-less, builds permalink + createdAt", () => {
    const recs = mapUserTimeline(CLASSIC_USER);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("post_1");
    expect(recs[0]!.url).toBe("https://www.instagram.com/p/ABC123/");
    expect(recs[0]!.fields.likeCount).toBe(100);
    expect(recs[0]!.createdAt).toBe(new Date(1_700_000_000 * 1000).toISOString());
  });
  it("honors a limit", () => {
    const many = {
      edge_owner_to_timeline_media: {
        edges: [1, 2, 3].map((n) => ({ node: { id: `p${n}`, shortcode: `s${n}` } })),
      },
    };
    expect(mapUserTimeline(many, 2)).toHaveLength(2);
  });
  it("maps xdt timeline too", () => {
    const recs = mapUserTimeline(XDT_USER);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("333");
    expect(recs[0]!.fields.isVideo).toBe(true);
  });
  it("maps a profile record with counts", () => {
    const recs = mapProfile(CLASSIC_USER);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("12345");
    expect(recs[0]!.url).toBe("https://www.instagram.com/alice/");
    expect(recs[0]!.fields.followerCount).toBe(500);
    expect(recs[0]!.fields.postCount).toBe(2);
    expect(recs[0]!.fields.isVerified).toBe(true);
  });
  it("returns [] on a bad/blocked shape", () => {
    expect(mapUserTimeline(null)).toEqual([]);
    expect(mapUserTimeline({})).toEqual([]);
    expect(mapProfile({})).toEqual([]);
  });

  it.each([12345, "12345", "9007199254740993"])("preserves a provider identity %s as a string", (id) => {
    expect(mapProfile({ ...CLASSIC_USER, id })[0]?.id).toBe(String(id));
  });

  it("reads the pk identity from the modern profile shape", () => {
    expect(mapProfile({ ...CLASSIC_USER, id: undefined, pk: 12345 })[0]?.id).toBe("12345");
  });

  it.each([undefined, null, "", "alice", true, {}, -1, 1.5, Infinity, NaN, 9007199254740992])(
    "keeps an unusable identity %s distinct from a numeric username",
    (id) => {
      const [record] = mapProfile({ ...CLASSIC_USER, username: "12345", id });
      expect(record?.fields.username).toBe("12345");
      expect(record?.id).toBe("username:12345");
    },
  );
});

describe("findUserObject / extractEmbeddedUser", () => {
  it("deep-finds a user nested under rotating keys", () => {
    const nested = { a: { b: { data: { user: CLASSIC_USER } } } };
    expect(findUserObject(nested)?.username).toBe("alice");
  });
  it("extracts the user from an application/json script blob", () => {
    const html =
      `<html><head></head><body>` +
      `<script type="application/json" data-sjs>${JSON.stringify({ require: [{ user: CLASSIC_USER }] })}</script>` +
      `</body></html>`;
    const user = extractEmbeddedUser(html);
    expect(user?.username).toBe("alice");
    expect(mapProfile(user).length).toBe(1);
  });
  it("extracts from legacy window._sharedData", () => {
    const shared = { entry_data: { ProfilePage: [{ graphql: { user: XDT_USER } }] } };
    const html = `<script>window._sharedData = ${JSON.stringify(shared)};</script>`;
    expect(extractEmbeddedUser(html)?.username).toBe("bob");
  });
  it("returns null when no user is embedded", () => {
    expect(extractEmbeddedUser("<html><body>nothing</body></html>")).toBeNull();
    expect(extractEmbeddedUser("")).toBeNull();
  });
});

describe("instagramProvider", () => {
  it("passes conformance and matches instagram URLs", () => {
    expect(checkProviderShape(instagramProvider)).toEqual([]);
    expect(instagramProvider.matches("https://www.instagram.com/alice/")).toBe(true);
    expect(instagramProvider.matches("https://reddit.com/r/x")).toBe(false);
    expect(instagramProvider.capabilityForUrl!("https://www.instagram.com/alice/")).toBe("posts");
    expect(instagramProvider.capabilityForUrl!("https://www.instagram.com/explore")).toBeNull();
  });

  it("returns null (INAPPLICABLE) when no browser seam is configured", async () => {
    const r = await instagramProvider.fetch(
      { capability: "posts", url: "https://www.instagram.com/alice/" },
      {} as PlatformContext,
    );
    expect(r).toBeNull();
  });

  it("Path B1: parses posts from the embedded HTML (browserRenderHtml)", async () => {
    const html = `<script type="application/json">${JSON.stringify({ data: { user: CLASSIC_USER } })}</script>`;
    const browserRenderHtml = vi.fn(async (u: string) => {
      expect(u).toBe("https://www.instagram.com/alice/");
      return html;
    });
    const r = await instagramProvider.fetch(
      { capability: "posts", url: "https://www.instagram.com/alice/" },
      { browserRenderHtml } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.id).toBe("post_1");
    expect(checkResultShape(r!)).toEqual([]);
    expect(browserRenderHtml).toHaveBeenCalledTimes(1);
  });

  it("Path B1: serves a profile record via embedded HTML", async () => {
    const html = `<script type="application/json">${JSON.stringify({ user: CLASSIC_USER })}</script>`;
    const r = await instagramProvider.fetch(
      { capability: "profile", input: { username: "alice" } },
      { browserRenderHtml: async () => html } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("profile");
    expect(r!.records[0]!.fields.followerCount).toBe(500);
  });

  it("Path B2: falls back to XHR capture when the HTML has no user", async () => {
    const browserRenderHtml = vi.fn(async () => "<html>no user here</html>");
    const browserCapture = vi.fn(async (_u: string, marker: string) => {
      expect(marker).toBe("/web_profile_info/");
      return { data: { user: XDT_USER } };
    });
    const r = await instagramProvider.fetch(
      { capability: "posts", input: { username: "bob" } },
      { browserRenderHtml, browserCapture } as unknown as PlatformContext,
    );
    expect(browserRenderHtml).toHaveBeenCalledTimes(1);
    expect(browserCapture).toHaveBeenCalledTimes(1);
    expect(r!.records[0]!.id).toBe("333");
  });
});

describe("current IG web schema (2026 PolarisProfile shape)", () => {
  // Real nesting observed on a live logged-out profile render: the user object
  // sits 13 levels deep under the `require`/`__bbox` bootstrap and carries FLAT
  // counts, not the legacy `edge_*: {count}` graph. Both facts previously
  // defeated extraction (depth cutoff was 12; counts were read only off edges).
  const modernUser = {
    id: "528817151",
    username: "nasa",
    full_name: "NASA",
    biography: "Making the seemingly impossible, possible.",
    is_verified: true,
    is_private: false,
    profile_pic_url: "https://example.test/nasa.jpg",
    follower_count: 104428239,
    following_count: 84,
    media_count: 4212,
  };
  const embedded = {
    require: [[0, 3, [0, { __bbox: { require: [[0, 3, [1, { __bbox: { result: { data: {
      xig_user_by_username: modernUser,
    } } } }]]] } }]]],
  };

  it("finds the user object at depth 13", () => {
    const found = findUserObject(embedded);
    expect(found?.username).toBe("nasa");
  });

  it("extracts it from an application/json script blob", () => {
    const html = `<html><body><script type="application/json">${JSON.stringify(embedded)}</script></body></html>`;
    expect(extractEmbeddedUser(html)?.username).toBe("nasa");
  });

  it("maps flat follower/following/media counts", () => {
    const [rec] = mapProfile(modernUser);
    expect(rec?.fields.followerCount).toBe(104428239);
    expect(rec?.fields.followingCount).toBe(84);
    expect(rec?.fields.postCount).toBe(4212);
  });

  it("still prefers the legacy edge counts when present", () => {
    const [rec] = mapProfile({
      username: "legacy",
      edge_followed_by: { count: 7 },
      edge_follow: { count: 8 },
      edge_owner_to_timeline_media: { count: 9 },
      follower_count: 999,
    });
    expect(rec?.fields.followerCount).toBe(7);
    expect(rec?.fields.followingCount).toBe(8);
    expect(rec?.fields.postCount).toBe(9);
  });
});

describe("meta-description counts (only source of postCount)", () => {
  // IG sends `all_media_count: null` in the embedded JSON, so a logged-out
  // render exposes the post count ONLY here.
  const REAL = '<meta property="og:description" content="104M Followers, 96 Following, 4,889 Posts - See Instagram photos and videos from NASA (@nasa)">';

  it("reads posts from the real og:description", () => {
    expect(extractMetaCounts(REAL).posts).toBe(4889);
  });

  it("expands abbreviated follower counts", () => {
    expect(extractMetaCounts(REAL).followers).toBe(104_000_000);
    expect(extractMetaCounts(REAL).following).toBe(96);
  });

  it("falls back to the name=description variant", () => {
    const html = '<meta content="1.2K Followers, 10 Following, 7 Posts - x" name="description">';
    expect(extractMetaCounts(html)).toEqual({ followers: 1200, following: 10, posts: 7 });
  });

  it("returns nothing for html without a usable meta tag", () => {
    expect(extractMetaCounts("<html><body>no meta</body></html>")).toEqual({});
    expect(extractMetaCounts("")).toEqual({});
  });

  it("parses compact counts", () => {
    expect(parseCompactCount("4,889")).toBe(4889);
    expect(parseCompactCount("104M")).toBe(104_000_000);
    expect(parseCompactCount("1.2K")).toBe(1200);
    expect(parseCompactCount("2.5B")).toBe(2_500_000_000);
    expect(parseCompactCount(undefined)).toBeUndefined();
    expect(parseCompactCount("not-a-number")).toBeUndefined();
  });
});
