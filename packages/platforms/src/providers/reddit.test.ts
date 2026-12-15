import { describe, it, expect, vi } from "vitest";
import { redditProvider, mapListing, mapUserAbout, redditUser } from "./reddit.js";
import { checkProviderShape, checkResultShape } from "../test-helpers/conformance.js";

const listing = {
  kind: "Listing",
  data: {
    children: [
      {
        kind: "t3",
        data: {
          id: "abc123",
          title: "Hello world",
          permalink: "/r/test/comments/abc123/hello_world/",
          author: "someone",
          score: 42,
          num_comments: 7,
          created_utc: 1785940800,
          selftext: "body text",
          subreddit: "test",
        },
      },
    ],
  },
};

const okJson = (body: unknown): Response =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

describe("redditProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(redditProvider)).toEqual([]);
  });

  // Reddit's public pages and `.json` endpoints need no auth, so the ladder must
  // keep climbing rungs 0-5 for them instead of short-circuiting to rung 6 —
  // this provider returns null on any non-OK response (404/429/5xx).
  it("does not declare shortCircuits (publicly fetchable, no authwall)", () => {
    expect(redditProvider.shortCircuits === true).toBe(false);
  });
});

describe("mapListing", () => {
  it("maps children to records with structured fields", () => {
    const recs = mapListing(listing);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("abc123");
    expect(recs[0]!.url).toBe("https://www.reddit.com/r/test/comments/abc123/hello_world/");
    expect(recs[0]!.fields.score).toBe(42);
    expect(recs[0]!.fields.num_comments).toBe(7);
    expect(recs[0]!.createdAt).toBe("2026-08-05T14:40:00.000Z");
  });

  it("returns an empty array for a malformed payload", () => {
    expect(mapListing(null)).toEqual([]);
    expect(mapListing({})).toEqual([]);
    expect(mapListing({ data: { children: "nope" } })).toEqual([]);
  });

  it("skips children with no id", () => {
    expect(mapListing({ data: { children: [{ kind: "t3", data: {} }] } })).toEqual([]);
  });

  it("maps the comments listing from a two-element array payload (post + comments)", () => {
    const commentChild = {
      kind: "t1",
      data: {
        id: "c1",
        body: "nice post",
        author: "someone",
        score: 3,
        created_utc: 1785940800,
      },
    };
    const arrayPayload = [listing, { kind: "Listing", data: { children: [commentChild] } }];
    const recs = mapListing(arrayPayload);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("c1");
    expect(recs[0]!.fields.body).toBe("nice post");
  });

  it("returns an empty array when the last element of an array payload is malformed", () => {
    expect(mapListing([listing, null])).toEqual([]);
    expect(mapListing([listing, {}])).toEqual([]);
    expect(mapListing([listing, { data: { children: "nope" } }])).toEqual([]);
  });

  // Same guards must hold on the FIRST-element path taken for non-"comments".
  it("keeps every guard when selecting the first element for a non-comments capability", () => {
    expect(mapListing([], "posts")).toEqual([]);
    expect(mapListing([null, listing], "posts")).toEqual([]);
    expect(mapListing([{}, listing], "posts")).toEqual([]);
    expect(mapListing([{ data: { children: "nope" } }, listing], "posts")).toEqual([]);
    expect(mapListing([{ data: { children: [{ kind: "t3", data: {} }] } }], "posts")).toEqual([]);
    expect(mapListing([], "comments")).toEqual([]);
  });
});

describe("redditProvider.matches", () => {
  it("matches reddit hosts", () => {
    expect(redditProvider.matches("https://www.reddit.com/r/test")).toBe(true);
    expect(redditProvider.matches("https://old.reddit.com/r/test")).toBe(true);
  });

  it("rejects lookalike hosts and malformed URLs", () => {
    expect(redditProvider.matches("https://reddit.com.evil.com/r/x")).toBe(false);
    expect(redditProvider.matches("bad url")).toBe(false);
  });
});

describe("redditProvider.fetch", () => {
  it("appends .json to a URL request and returns records at zero cost", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    const r = await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.costUsd).toBe(0);
    expect(r!.engine).toBe("native");
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/r/test.json?limit=25");
  });

  it("strips a trailing slash before appending .json", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test/" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/r/test.json?limit=25");
  });

  it("does not double-suffix a URL that already ends in .json", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test.json" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/r/test.json?limit=25");
  });

  it("appends .json to the PATH and preserves an existing query (sort/time param)", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/aww/top/?t=week" },
      { fetch: f as unknown as typeof fetch },
    );
    // The old string-replace produced `?t=week.json?limit=25` (Reddit 404s that).
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/r/aww/top.json?t=week&limit=25");
  });

  it("builds a search URL for a direct search request", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    await redditProvider.fetch(
      { capability: "search", input: { platform: "reddit", q: "hyper crawl" }, limit: 5 },
      { fetch: f as unknown as typeof fetch },
    );
    expect(f.mock.calls[0]![0]).toBe(
      "https://www.reddit.com/search.json?q=hyper+crawl&limit=5",
    );
  });

  it("returns null for a search with no query", async () => {
    const f = vi.fn();
    const r = await redditProvider.fetch(
      { capability: "search", input: { platform: "reddit" } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  // A submission permalink returns [postListing, commentsListing]. Which element
  // is right depends on the capability, and `posts` is capabilities[0] — exactly
  // what platformFetchDefault sends for a bare URL — so taking the last element
  // unconditionally dropped the post and returned comments labelled "posts".
  const commentChild = {
    kind: "t1",
    data: { id: "c1", body: "nice post", author: "someone", score: 3 },
  };
  const permalinkPayload = [listing, { kind: "Listing", data: { children: [commentChild] } }];

  it("returns the POST record for capability 'posts' on a permalink payload", async () => {
    const f = vi.fn().mockResolvedValue(okJson(permalinkPayload));
    const r = await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test/comments/abc123/hello_world" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r!.kind).toBe("posts");
    expect(r!.records).toHaveLength(1);
    expect(r!.records[0]!.id).toBe("abc123");
    expect(r!.records[0]!.fields.title).toBe("Hello world");
  });

  it("returns the COMMENT records for capability 'comments' on the same payload", async () => {
    const f = vi.fn().mockResolvedValue(okJson(permalinkPayload));
    const r = await redditProvider.fetch(
      { capability: "comments", url: "https://www.reddit.com/r/test/comments/abc123/hello_world" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r!.kind).toBe("comments");
    expect(r!.records).toHaveLength(1);
    expect(r!.records[0]!.id).toBe("c1");
    expect(r!.records[0]!.fields.body).toBe("nice post");
  });

  it("returns null on a non-OK response", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 429 } as Response);
    const r = await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
  });

  it("reports an HTTP refusal instead of a silent null (Reddit 403s datacenter IPs)", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 403 } as Response);
    const reasons: string[] = [];
    const r = await redditProvider.fetch(
      { capability: "search", input: { q: "web scraping playwright" } },
      { fetch: f as unknown as typeof fetch, onUnavailable: (why) => reasons.push(why) },
    );
    expect(r).toBeNull();
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("HTTP 403");
    expect(reasons[0]).toContain("/search.json");
    expect(reasons[0]).toContain("no Reddit credential");
    expect(reasons[0]).not.toContain("web scraping");
  });

  const ABOUT = {
    kind: "t2",
    data: {
      id: "u1",
      name: "alice",
      total_karma: 1234,
      link_karma: 200,
      comment_karma: 1034,
      created_utc: 1785940800,
      verified: true,
      subreddit: { public_description: "hi there" },
    },
  };

  it("fetches /user/<name>/about.json and maps a profile record (URL-addressed)", async () => {
    const f = vi.fn().mockResolvedValue(okJson(ABOUT));
    const r = await redditProvider.fetch(
      { capability: "profile", url: "https://www.reddit.com/user/alice" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/user/alice/about.json");
    expect(r!.kind).toBe("profile");
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.id).toBe("u1");
    expect(r!.records[0]!.url).toBe("https://www.reddit.com/user/alice");
    expect(r!.records[0]!.fields.total_karma).toBe(1234);
    expect(checkResultShape(r!)).toEqual([]);
  });

  it("resolves the username from direct input for a profile request", async () => {
    const f = vi.fn().mockResolvedValue(okJson(ABOUT));
    await redditProvider.fetch(
      { capability: "profile", input: { platform: "reddit", username: "bob" } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/user/bob/about.json");
  });

  it("returns null for a profile request with no resolvable username", async () => {
    const f = vi.fn();
    const r = await redditProvider.fetch(
      { capability: "profile", input: { platform: "reddit" } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});

describe("mapUserAbout / redditUser", () => {
  it("maps an about payload and returns [] on a bad shape", () => {
    expect(mapUserAbout({ data: { name: "x", id: "i" } })[0]!.id).toBe("i");
    expect(mapUserAbout(null)).toEqual([]);
    expect(mapUserAbout({ data: {} })).toEqual([]);
  });
  it("extracts a username from /user and /u URLs", () => {
    expect(redditUser("https://www.reddit.com/user/alice")).toBe("alice");
    expect(redditUser("https://www.reddit.com/u/bob/")).toBe("bob");
    expect(redditUser("https://www.reddit.com/r/test")).toBeNull();
    expect(redditUser(undefined)).toBeNull();
  });
});
