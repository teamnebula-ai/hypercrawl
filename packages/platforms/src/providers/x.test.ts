import { describe, it, expect, vi } from "vitest";
import {
  classifyX,
  collectTweetResults,
  mapTweet,
  mapUserTweets,
  findUserResult,
  mapXProfile,
  xProvider,
  TIMELINE_QUERY,
} from "./x.js";
import { urlMatches } from "./tiktok-capture.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";
import type { PlatformContext } from "../types.js";

/** A UserTweets timeline: instructions -> entries -> ... -> tweet_results.result. */
const USER_TWEETS = {
  data: {
    user: {
      result: {
        timeline_v2: {
          timeline: {
            instructions: [
              {
                type: "TimelineAddEntries",
                entries: [
                  {
                    entryId: "tweet-1",
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            __typename: "Tweet",
                            rest_id: "111",
                            core: {
                              user_results: { result: { legacy: { screen_name: "alice", name: "Alice" } } },
                            },
                            legacy: {
                              id_str: "111",
                              full_text: "hello world #hi",
                              created_at: "Wed Oct 10 20:19:24 +0000 2018",
                              favorite_count: 10,
                              retweet_count: 2,
                              reply_count: 1,
                              quote_count: 0,
                              lang: "en",
                              entities: { hashtags: [{ text: "hi" }] },
                            },
                          },
                        },
                      },
                    },
                  },
                  {
                    entryId: "tweet-2",
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            __typename: "TweetWithVisibilityResults",
                            tweet: {
                              rest_id: "222",
                              core: { user_results: { result: { legacy: { screen_name: "alice" } } } },
                              legacy: { id_str: "222", full_text: "second", favorite_count: 5 },
                            },
                          },
                        },
                      },
                    },
                  },
                  { entryId: "cursor-bottom", content: { value: "abc", cursorType: "Bottom" } },
                ],
              },
            ],
          },
        },
      },
    },
  },
};

/** A UserByScreenName payload. */
const USER_BY_SCREEN_NAME = {
  data: {
    user: {
      result: {
        __typename: "User",
        rest_id: "999",
        is_blue_verified: true,
        legacy: {
          screen_name: "alice",
          name: "Alice A",
          description: "bio here",
          followers_count: 5000,
          friends_count: 100,
          statuses_count: 1234,
          favourites_count: 42,
          location: "SF",
          created_at: "Mon Mar 01 00:00:00 +0000 2010",
        },
      },
    },
  },
};

/** Current X GraphQL response: profile fields moved out of `legacy`. */
const USER_BY_SCREEN_NAME_CURRENT = {
  data: {
    user: {
      result: {
        __typename: "User",
        rest_id: "999",
        is_blue_verified: true,
        core: { screen_name: "alice", name: "Alice A", created_at: "2010-03-01T00:00:00Z" },
        profile_bio: { description: "bio here" },
        relationship_counts: { followers: 5000, following: 100 },
        tweet_counts: { tweets: 1234 },
        action_counts: { favorites_count: 42 },
        location: { location: "SF" },
        verification: { verified: true },
      },
    },
  },
};

describe("classifyX", () => {
  it("classifies profile and tweet URLs on x.com and twitter.com", () => {
    expect(classifyX("https://x.com/alice")).toEqual({ kind: "profile", handle: "alice" });
    expect(classifyX("https://twitter.com/alice")).toEqual({ kind: "profile", handle: "alice" });
    expect(classifyX("https://x.com/alice/status/111")).toEqual({
      kind: "tweet",
      handle: "alice",
      tweetId: "111",
    });
  });
  it("rejects reserved paths and non-x hosts", () => {
    expect(classifyX("https://x.com/home")).toBeNull();
    expect(classifyX("https://x.com/i/lists/1")).toBeNull();
    expect(classifyX("https://example.com/alice")).toBeNull();
  });
});

describe("collectTweetResults / mapTweet / mapUserTweets", () => {
  it("collects tweets across entries and unwraps visibility results", () => {
    const tweets = collectTweetResults(USER_TWEETS);
    expect(tweets.map((t) => t.rest_id)).toEqual(["111", "222"]);
  });
  it("maps a tweet with permalink, hashtags, ISO createdAt", () => {
    const rec = mapTweet(collectTweetResults(USER_TWEETS)[0]!)!;
    expect(rec.id).toBe("111");
    expect(rec.url).toBe("https://x.com/alice/status/111");
    expect(rec.fields.text).toBe("hello world #hi");
    expect(rec.fields.hashtags).toEqual(["hi"]);
    expect(rec.fields.favoriteCount).toBe(10);
    expect(rec.createdAt).toBe(new Date(Date.parse("Wed Oct 10 20:19:24 +0000 2018")).toISOString());
  });
  it("maps a whole timeline honoring a limit", () => {
    expect(mapUserTweets(USER_TWEETS)).toHaveLength(2);
    expect(mapUserTweets(USER_TWEETS, 1)).toHaveLength(1);
  });

  it("does NOT collect the quoted/retweeted original (a different author's post)", () => {
    const quote = {
      data: {
        user: {
          result: {
            timeline_v2: {
              timeline: {
                instructions: [
                  {
                    type: "TimelineAddEntries",
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                __typename: "Tweet",
                                rest_id: "500",
                                core: { user_results: { result: { legacy: { screen_name: "alice" } } } },
                                legacy: {
                                  id_str: "500",
                                  full_text: "look at this",
                                  quoted_status_result: {
                                    result: {
                                      __typename: "Tweet",
                                      rest_id: "999",
                                      legacy: { id_str: "999", full_text: "ORIGINAL by bob" },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    };
    // Only alice's tweet 500 — bob's nested original 999 must NOT pollute her posts.
    expect(collectTweetResults(quote).map((t) => t.rest_id)).toEqual(["500"]);
  });
  it("returns [] on a blocked/empty shape", () => {
    expect(mapUserTweets(null)).toEqual([]);
    expect(mapUserTweets({})).toEqual([]);
  });
});

describe("findUserResult / mapXProfile", () => {
  it("finds and maps the profile with counts + verified", () => {
    const recs = mapXProfile(USER_BY_SCREEN_NAME);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("999");
    expect(recs[0]!.url).toBe("https://x.com/alice");
    expect(recs[0]!.fields.followerCount).toBe(5000);
    expect(recs[0]!.fields.verified).toBe(true);
  });
  it("maps the current core/counts profile response without legacy", () => {
    const recs = mapXProfile(USER_BY_SCREEN_NAME_CURRENT);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      id: "999",
      url: "https://x.com/alice",
      createdAt: "2010-03-01T00:00:00.000Z",
      fields: {
        handle: "alice",
        name: "Alice A",
        description: "bio here",
        followerCount: 5000,
        followingCount: 100,
        tweetCount: 1234,
        likeCount: 42,
        verified: true,
        location: "SF",
      },
    });
  });
  it("returns [] when no user result present", () => {
    expect(mapXProfile({ data: {} })).toEqual([]);
    expect(findUserResult({ nope: true })).toBeNull();
  });
});

describe("xProvider", () => {
  it("passes conformance and matches x/twitter URLs", () => {
    expect(checkProviderShape(xProvider)).toEqual([]);
    expect(xProvider.matches("https://x.com/alice")).toBe(true);
    expect(xProvider.matches("https://twitter.com/alice")).toBe(true);
    expect(xProvider.matches("https://reddit.com/r/x")).toBe(false);
    expect(xProvider.capabilityForUrl!("https://x.com/alice")).toBe("posts");
    expect(xProvider.capabilityForUrl!("https://x.com/home")).toBeNull();
  });

  it("returns null (INAPPLICABLE) when no browser capture seam is configured", async () => {
    const r = await xProvider.fetch(
      { capability: "posts", url: "https://x.com/alice" },
      {} as PlatformContext,
    );
    expect(r).toBeNull();
  });

  it("Path B: captures the profile timeline XHR (either name) and maps posts", async () => {
    const browserCapture = vi.fn(async (navUrl: string, marker: string) => {
      expect(navUrl).toBe("https://x.com/alice");
      expect(marker).toBe(TIMELINE_QUERY);
      expect(urlMatches("https://x.com/i/api/graphql/abc/UserOriginalsTimeline?variables=1", marker)).toBe(true);
      expect(urlMatches("https://x.com/i/api/graphql/abc/UserTweets?variables=1", marker)).toBe(true);
      expect(urlMatches("https://x.com/i/api/graphql/abc/UserByScreenName", marker)).toBe(false);
      return USER_TWEETS;
    });
    const r = await xProvider.fetch(
      { capability: "posts", url: "https://x.com/alice" },
      { browserCapture } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.id).toBe("111");
    expect(checkResultShape(r!)).toEqual([]);
  });

  it("Path B: captures the UserByScreenName XHR for a profile", async () => {
    const browserCapture = vi.fn(async (_u: string, marker: string) => {
      expect(marker).toBe("UserByScreenName");
      return USER_BY_SCREEN_NAME;
    });
    const r = await xProvider.fetch(
      { capability: "profile", input: { handle: "alice" } },
      { browserCapture } as unknown as PlatformContext,
    );
    expect(r!.records[0]!.fields.tweetCount).toBe(1234);
  });
  it("uses one response for a profile even when multi-page capture is available", async () => {
    const browserCapture = vi.fn(async () => USER_BY_SCREEN_NAME_CURRENT);
    const browserCaptureAll = vi.fn(async () => []);
    const result = await xProvider.fetch(
      { capability: "profile", input: { handle: "alice" } },
      { browserCapture, browserCaptureAll } as unknown as PlatformContext,
    );
    expect(result?.records[0]?.fields.followerCount).toBe(5000);
    expect(browserCapture).toHaveBeenCalledOnce();
    expect(browserCaptureAll).not.toHaveBeenCalled();
  });

  it("Path B paginated: browserCaptureAll collects multiple UserTweets pages, deduped", async () => {
    const PAGE2 = {
      t: {
        tweet_results: {
          result: {
            __typename: "Tweet",
            rest_id: "333",
            core: { user_results: { result: { legacy: { screen_name: "alice" } } } },
            legacy: { id_str: "333", full_text: "p2" },
          },
        },
      },
      dup: {
        tweet_results: {
          result: {
            __typename: "Tweet",
            rest_id: "111",
            legacy: { id_str: "111", full_text: "dup" },
          },
        },
      },
    };
    const browserCaptureAll = vi.fn(async () => [USER_TWEETS, PAGE2]);
    const r = await xProvider.fetch(
      { capability: "posts", url: "https://x.com/alice" },
      { browserCaptureAll } as unknown as PlatformContext,
    );
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("native");
    expect(r!.records.map((x) => x.id)).toEqual(["111", "222", "333"]);
    expect(r!.records).toHaveLength(3);
    expect(browserCaptureAll).toHaveBeenCalledTimes(1);
  });
});


describe("mapTweet author handle", () => {
  it("reads screen_name from user.core, where X moved it in October 2026", () => {
    const rec = mapTweet({
      rest_id: "42",
      legacy: { full_text: "hello", created_at: "Sat Oct 11 01:01:55 +0000 2026" },
      core: { user_results: { result: { core: { screen_name: "Altimor" } } } },
    });
    expect(rec?.fields.screenName).toBe("Altimor");
    expect(rec?.url).toBe("https://x.com/Altimor/status/42");
  });
});

describe("mapTweet post context", () => {
  it("returns the full text of a long post instead of the cut-off legacy text", () => {
    const full = "Bootstrapping ground truth is the hard part of evals. ".repeat(8).trim();
    const rec = mapTweet({
      rest_id: "1",
      legacy: { full_text: `${full.slice(0, 270)}… https://t.co/abc` },
      note_tweet: { note_tweet_results: { result: { text: full } } },
    });
    expect(rec?.fields.text).toBe(full);
  });

  it("says whether a post carries media, links, a link card or a quoted post", () => {
    const rec = mapTweet({
      rest_id: "2",
      legacy: {
        full_text: "Watch the talks below https://t.co/v https://t.co/l",
        is_quote_status: true,
        entities: { urls: [{ expanded_url: "https://example.com/talks" }] },
        extended_entities: { media: [{ type: "video" }, { type: "photo" }] },
      },
      card: { legacy: { binding_values: [{ key: "title", value: { string_value: "Agent talks" } }] } },
      quoted_status_result: {
        result: {
          rest_id: "3",
          core: { user_results: { result: { core: { screen_name: "bob" } } } },
          legacy: { full_text: "short" },
          note_tweet: { note_tweet_results: { result: { text: "the quoted post, in full" } } },
        },
      },
    });
    expect(rec?.fields).toMatchObject({
      mediaTypes: ["video", "photo"],
      urls: ["https://example.com/talks"],
      cardTitle: "Agent talks",
      quotedText: "the quoted post, in full",
      quotedScreenName: "bob",
      isRetweet: false,
    });
  });

  it("marks a plain post with empty context fields and a retweet as a retweet", () => {
    expect(mapTweet({ rest_id: "4", legacy: { full_text: "just text" } })?.fields).toMatchObject({
      mediaTypes: [], urls: [], isRetweet: false,
    });
    expect(mapTweet({ rest_id: "5", legacy: { full_text: "RT @bob: hi", retweeted_status_result: { result: {} } } })?.fields.isRetweet).toBe(true);
  });
});
