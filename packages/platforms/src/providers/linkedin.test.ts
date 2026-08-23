import { describe, it, expect, vi } from "vitest";
import {
  linkedinProvider,
  classifyLinkedin,
  postsToHtml,
  mapVoyagerProfile,
  mapVoyagerCompany,
  mapVoyagerPosts,
} from "./linkedin.js";
import type { PlatformContext } from "../types.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";

const okJson = (items: unknown): Response =>
  ({ ok: true, status: 200, json: async () => items }) as unknown as Response;

const notOk = (status: number): Response =>
  ({ ok: false, status, json: async () => [] }) as unknown as Response;

/**
 * The endpoint and parsed JSON body of a mocked fetch call. Asserting on these
 * is what stops a wrong actor or a swapped request target (e.g. the activity
 * URL instead of the bare profile URL) from passing silently.
 */
const callOf = (
  f: { mock: { calls: unknown[][] } },
  i = 0,
): { endpoint: string; body: Record<string, unknown> } => {
  const call = f.mock.calls[i];
  if (!call) throw new Error(`fetch was not called ${i + 1} time(s)`);
  const init = call[1] as RequestInit;
  return {
    endpoint: String(call[0]),
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  };
};

const ctx = (f: unknown) => ({ apifyToken: "T", fetch: f as typeof fetch });

describe("linkedinProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(linkedinProvider)).toEqual([]);
  });

  // Order is no longer what the registry reads for a URL-addressed fetch —
  // capabilityForUrl answers that — but it is still this provider's declared
  // lead capability, so pin it.
  it("pins profile as the first capability", () => {
    expect(linkedinProvider.capabilities[0]).toBe("profile");
  });

  // What makes the registry ask for the RIGHT capability instead of guessing
  // capabilities[0] ("profile") for every linkedin.com URL.
  it("maps each URL shape to the capability that shape actually produces", () => {
    const cap = (u: string) => linkedinProvider.capabilityForUrl?.(u);
    expect(cap("https://www.linkedin.com/in/ada")).toBe("profile");
    expect(cap("https://www.linkedin.com/company/acme")).toBe("company");
    expect(cap("https://www.linkedin.com/company/acme/posts")).toBe("posts");
    expect(cap("https://www.linkedin.com/in/ada/recent-activity/all")).toBe("posts");
  });

  it("returns null from capabilityForUrl for an unroutable URL", () => {
    expect(linkedinProvider.capabilityForUrl?.("https://www.linkedin.com/feed/update/123")).toBeNull();
    expect(linkedinProvider.capabilityForUrl?.("not a url")).toBeNull();
  });

  // LinkedIn's authwall defeats every self-hosted browser, so it is the ONE
  // provider whose domain justifies short-circuiting the ladder to rung 6.
  it("declares shortCircuits (the domain walls normal crawling)", () => {
    expect(linkedinProvider.shortCircuits).toBe(true);
  });
});

describe("classifyLinkedin", () => {
  it("routes bare profiles, companies, and post tabs", () => {
    expect(classifyLinkedin("https://www.linkedin.com/in/abrivus")?.kind).toBe("profile");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme")?.kind).toBe("company");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme/posts")?.kind).toBe(
      "company-posts",
    );
    const activity = classifyLinkedin("https://www.linkedin.com/in/abrivus/recent-activity/all");
    expect(activity?.kind).toBe("profile-posts");
    expect(activity && activity.kind === "profile-posts" ? activity.baseProfileUrl : null).toBe(
      "https://www.linkedin.com/in/abrivus",
    );
  });

  it("does not over-match a hyphen-suffixed lookalike", () => {
    expect(
      classifyLinkedin("https://www.linkedin.com/in/x/recent-activity-summary"),
    ).toBeNull();
  });
});

describe("linkedinProvider.matches", () => {
  it("matches linkedin hosts including subdomains", () => {
    expect(linkedinProvider.matches("https://www.linkedin.com/in/x")).toBe(true);
    expect(linkedinProvider.matches("https://de.linkedin.com/in/x")).toBe(true);
  });

  it("rejects lookalike hosts and malformed URLs", () => {
    expect(linkedinProvider.matches("https://notlinkedin.com.evil.com/in/x")).toBe(false);
    expect(linkedinProvider.matches("not a url")).toBe(false);
  });
});

describe("linkedinProvider.fetch", () => {
  it("is inert without an Apify token", async () => {
    const f = vi.fn();
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/x" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("returns null for an unroutable LinkedIn path", async () => {
    const f = vi.fn();
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/feed/update/123" },
      { apifyToken: "T", fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  // The tool schema promises "which capability to invoke", so a URL whose route
  // produces something else is INAPPLICABLE (null), not mislabeled data.
  it("returns null when the URL's route does not produce the requested capability", async () => {
    const f = vi.fn();
    // /in/<slug> is a profile route; asking it for "posts" must not return a profile.
    const posts = await linkedinProvider.fetch(
      { capability: "posts", url: "https://www.linkedin.com/in/ada" },
      ctx(f),
    );
    expect(posts).toBeNull();
    // /company/<slug> is a company route; asking it for "profile" must be null too.
    const profile = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/company/acme" },
      ctx(f),
    );
    expect(profile).toBeNull();
    // No actor call is billed for an inapplicable request.
    expect(f).not.toHaveBeenCalled();
  });

  it("returns STRUCTURED records for a profile, not just html", async () => {
    const f = vi.fn().mockResolvedValue(
      okJson([
        {
          firstName: "Ada",
          lastName: "Lovelace",
          headline: "Engineer",
          followerCount: 4200,
          linkedinUrl: "https://www.linkedin.com/in/ada",
          experience: [{ position: "Founder", companyName: "Acme", duration: "2y" }],
        },
      ]),
    );
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/ada" },
      { apifyToken: "T", fetch: f as unknown as typeof fetch },
    );

    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.kind).toBe("profile");
    expect(r!.records).toHaveLength(1);
    // The point of the migration: structure survives.
    expect(r!.records[0]!.fields.followerCount).toBe(4200);
    expect(r!.records[0]!.fields.headline).toBe("Engineer");
    expect(r!.engine).toBe("apify:harvestapi~linkedin-profile-scraper");
    // And the markdown path still gets its html.
    expect(r!.html).toContain("<h1>Ada Lovelace</h1>");
  });

  it("propagates a transient error instead of swallowing it", async () => {
    const f = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    await expect(
      linkedinProvider.fetch(
        { capability: "profile", url: "https://www.linkedin.com/in/ada" },
        { apifyToken: "T", fetch: f as unknown as typeof fetch },
      ),
    ).rejects.toThrow("ECONNRESET");
  });

  it("returns null (not a throw) when the actor responds non-OK", async () => {
    const f = vi.fn().mockResolvedValue(notOk(500));
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/ada" },
      ctx(f),
    );
    expect(r).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("falls back to the request url when the actor returns an empty linkedinUrl", async () => {
    const url = "https://www.linkedin.com/in/ada";
    const f = vi.fn().mockResolvedValue(okJson([{ firstName: "Ada", linkedinUrl: "" }]));
    const r = await linkedinProvider.fetch({ capability: "profile", url }, ctx(f));
    expect(r!.records[0]!.id).toBe(url);
    expect(checkResultShape(r!)).toEqual([]);
  });
});

describe("linkedinProvider.fetch request bodies", () => {
  it("posts {companies:[url]} to the company actor", async () => {
    const url = "https://www.linkedin.com/company/acme";
    const f = vi.fn().mockResolvedValue(okJson([{ name: "Acme", linkedinUrl: url }]));
    const r = await linkedinProvider.fetch({ capability: "company", url }, ctx(f));

    const { endpoint, body } = callOf(f);
    expect(endpoint).toContain("/acts/harvestapi~linkedin-company/run-sync-get-dataset-items");
    expect(body).toEqual({ companies: [url] });
    expect(r!.kind).toBe("company");
    expect(r!.engine).toBe("apify:harvestapi~linkedin-company");
  });

  it("posts {targetUrls:[url], maxPosts:20} to the company-posts actor", async () => {
    const url = "https://www.linkedin.com/company/acme/posts";
    const f = vi.fn().mockResolvedValue(okJson([{ text: "hello", url: "https://p/1" }]));
    const r = await linkedinProvider.fetch({ capability: "posts", url }, ctx(f));

    const { endpoint, body } = callOf(f);
    expect(endpoint).toContain(
      "/acts/harvestapi~linkedin-company-posts/run-sync-get-dataset-items",
    );
    expect(body).toEqual({ targetUrls: [url], maxPosts: 20 });
    expect(r!.kind).toBe("posts");
    expect(r!.engine).toBe("apify:harvestapi~linkedin-company-posts");
  });

  it("honors req.limit as maxPosts", async () => {
    const url = "https://www.linkedin.com/company/acme/posts";
    const f = vi.fn().mockResolvedValue(okJson([{ text: "hello", url: "https://p/1" }]));
    await linkedinProvider.fetch({ capability: "posts", url, limit: 5 }, ctx(f));

    expect(callOf(f).body).toEqual({ targetUrls: [url], maxPosts: 5 });
  });

  it("sends the BARE profile url to the profile-posts actor, not the activity url", async () => {
    const activityUrl = "https://www.linkedin.com/in/ada/recent-activity/all";
    const f = vi.fn().mockResolvedValue(okJson([{ text: "hello", url: "https://p/1" }]));
    const r = await linkedinProvider.fetch({ capability: "posts", url: activityUrl }, ctx(f));

    const { endpoint, body } = callOf(f);
    expect(endpoint).toContain(
      "/acts/harvestapi~linkedin-profile-posts/run-sync-get-dataset-items",
    );
    // The substitution a typo would silently break: baseProfileUrl, NOT req.url.
    expect(body).toEqual({ targetUrls: ["https://www.linkedin.com/in/ada"], maxPosts: 20 });
    expect(body.targetUrls).not.toContain(activityUrl);
    expect(r!.engine).toBe("apify:harvestapi~linkedin-profile-posts");
  });
});

/**
 * Ported from the specialist hardening in #122 / #126, which lived in
 * packages/core/src/specialists.ts — the file this provider replaced. Moving LinkedIn off the
 * HTML-only specialist deleted the guards along with it, so these pin them against the new
 * render site instead. `post.url` comes from the Apify actor response, which is
 * attacker-influenceable via post content, and `PlatformResult.html` feeds the markdown path.
 */
describe("postsToHtml link hardening", () => {
  it("escapes link attributes and omits executable URL schemes", () => {
    const html = postsToHtml([
      { text: "Quoted link", url: 'https://example.test/path?value="quoted"&other=1' },
      { text: "Executable link", url: "javascript:alert(1)" },
      { text: "Data link", url: "data:text/html;base64,PHNjcmlwdD4=" },
    ]);

    // An attribute-breaking quote must not survive into href="...". Two layers stop it and the
    // first one wins here: safeLink runs the value through `new URL()`, whose normalisation
    // percent-encodes the quote, so escAttribute never sees a raw one on this path. Assert the
    // property (no raw quote inside the attribute) rather than either mechanism, so the test
    // still holds if the normalisation order changes.
    const href = html.match(/href="([^"]*)"/)?.[1] ?? "";
    expect(href).not.toBe("");
    expect(href).not.toContain('"');
    expect(href).toContain("%22");

    // Non-http(s) schemes are dropped entirely rather than rendered as a link.
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).toContain("Executable link");
  });

  it("still renders ordinary http and https links", () => {
    const html = postsToHtml([{ text: "Normal", url: "https://www.linkedin.com/posts/abc" }]);
    expect(html).toContain('<a href="https://www.linkedin.com/posts/abc">');
  });
});

describe("LinkedIn native (Path B — Voyager capture)", () => {
  const PROFILE_PAGE = {
    data: {},
    included: [
      {
        entityUrn: "urn:li:fsd_profile:ACoAAB",
        firstName: "Alice",
        lastName: "Ampere",
        headline: { text: "Staff Engineer" },
        occupation: { text: "Staff Engineer at Acme" },
        publicIdentifier: "alice-ampere",
        locationName: "San Francisco",
      },
    ],
  };
  const COMPANY_PAGE = {
    included: [
      {
        entityUrn: "urn:li:fsd_company:123",
        name: "Acme",
        universalName: "acme",
        staffCount: 500,
        tagline: { text: "We make things" },
      },
    ],
  };
  const POSTS_PAGE = {
    included: [
      {
        entityUrn: "urn:li:activity:6789",
        commentary: { text: { text: "hello world" } },
        actor: { name: { text: "Alice Ampere" } },
        socialDetail: { totalSocialActivityCounts: { numLikes: 10, numComments: 2 } },
      },
      { entityUrn: "urn:li:activity:6790", commentary: { text: "second post" } },
    ],
  };

  it("maps a Voyager profile page", () => {
    const recs = mapVoyagerProfile([PROFILE_PAGE]);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("urn:li:fsd_profile:ACoAAB");
    expect(recs[0]!.url).toBe("https://www.linkedin.com/in/alice-ampere");
    expect(recs[0]!.fields.headline).toBe("Staff Engineer");
    expect(recs[0]!.fields.firstName).toBe("Alice");
  });

  it("maps a Voyager company page", () => {
    const recs = mapVoyagerCompany([COMPANY_PAGE]);
    expect(recs[0]!.fields.staffCount).toBe(500);
    expect(recs[0]!.url).toBe("https://www.linkedin.com/company/acme");
  });

  it("maps Voyager posts with counts + permalink, deduped", () => {
    const recs = mapVoyagerPosts([POSTS_PAGE, POSTS_PAGE]); // duplicate page -> dedupe by urn
    expect(recs).toHaveLength(2);
    expect(recs[0]!.fields.text).toBe("hello world");
    expect(recs[0]!.fields.numLikes).toBe(10);
    expect(recs[0]!.url).toBe("https://www.linkedin.com/feed/update/urn:li:activity:6789/");
    expect(recs[1]!.fields.text).toBe("second post");
  });

  it("prefers NATIVE over Apify when a browser capture is wired", async () => {
    const browserCaptureAll = vi.fn(async (u: string, marker: string) => {
      expect(u).toBe("https://www.linkedin.com/in/alice-ampere");
      expect(marker).toBe("/voyager/api/");
      return [PROFILE_PAGE];
    });
    // apifyToken present too — native must win and Apify must NOT be called.
    const apifyFetch = vi.fn();
    const ctx = {
      browserCaptureAll,
      apifyToken: "tok",
      fetch: apifyFetch as unknown as typeof fetch,
    } as unknown as PlatformContext;
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/alice-ampere" },
      ctx,
    );
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.fields.firstName).toBe("Alice");
    expect(checkResultShape(r!)).toEqual([]);
    expect(apifyFetch).not.toHaveBeenCalled();
  });

  it("falls back to Apify when native capture yields nothing", async () => {
    const browserCaptureAll = vi.fn(async () => [{ included: [] }]); // no profile entity
    const apifyFetch = vi.fn(async () => okJson([{ linkedinUrl: "https://www.linkedin.com/in/alice-ampere", firstName: "Alice" }]));
    const ctx = {
      browserCaptureAll,
      apifyToken: "tok",
      fetch: apifyFetch as unknown as typeof fetch,
    } as unknown as PlatformContext;
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/alice-ampere" },
      ctx,
    );
    expect(browserCaptureAll).toHaveBeenCalledTimes(1);
    expect(apifyFetch).toHaveBeenCalledTimes(1);
    expect(r!.engine).toContain("apify:");
  });
});
