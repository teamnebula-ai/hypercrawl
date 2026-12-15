import { describe, it, expect, vi } from "vitest";
import {
  linkedinProvider,
  classifyLinkedin,
  mapVoyagerProfile,
  mapVoyagerCompany,
  mapVoyagerPosts,
} from "./linkedin.js";
import type { PlatformContext } from "../types.js";
import { checkProviderShape, checkResultShape } from "../test-helpers/conformance.js";

describe("linkedinProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(linkedinProvider)).toEqual([]);
  });

  it("pins profile as the first capability", () => {
    expect(linkedinProvider.capabilities[0]).toBe("profile");
  });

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

  it("declares shortCircuits (the domain walls anonymous crawling)", () => {
    expect(linkedinProvider.shortCircuits).toBe(true);
  });
});

describe("classifyLinkedin", () => {
  it("routes bare profiles, companies, and post tabs", () => {
    expect(classifyLinkedin("https://www.linkedin.com/in/abrivus")?.kind).toBe("profile");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme")?.kind).toBe("company");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme/posts")?.kind).toBe("company-posts");
    const activity = classifyLinkedin("https://www.linkedin.com/in/abrivus/recent-activity/all");
    expect(activity?.kind).toBe("profile-posts");
    expect(activity && activity.kind === "profile-posts" ? activity.baseProfileUrl : null).toBe(
      "https://www.linkedin.com/in/abrivus",
    );
  });

  it("does not over-match a hyphen-suffixed lookalike", () => {
    expect(classifyLinkedin("https://www.linkedin.com/in/x/recent-activity-summary")).toBeNull();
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

describe("LinkedIn native (Voyager capture)", () => {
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
    const recs = mapVoyagerPosts([POSTS_PAGE, POSTS_PAGE]);
    expect(recs).toHaveLength(2);
    expect(recs[0]!.fields.text).toBe("hello world");
    expect(recs[0]!.fields.numLikes).toBe(10);
    expect(recs[0]!.url).toBe("https://www.linkedin.com/feed/update/urn:li:activity:6789/");
    expect(recs[1]!.fields.text).toBe("second post");
  });

  it("keeps the correct URN type in the permalink for ugcPost / share", () => {
    const recs = mapVoyagerPosts([
      {
        included: [
          { entityUrn: "urn:li:ugcPost:111", commentary: { text: { text: "ugc" } } },
          { entityUrn: "urn:li:share:222", commentary: { text: { text: "share" } } },
        ],
      },
    ]);
    // Must NOT splice the id into urn:li:activity: — that 404s.
    expect(recs[0]!.url).toBe("https://www.linkedin.com/feed/update/urn:li:ugcPost:111/");
    expect(recs[1]!.url).toBe("https://www.linkedin.com/feed/update/urn:li:share:222/");
  });

  it("captures via the account-pool browser and returns native records", async () => {
    const browserCaptureAll = vi.fn(async (u: string, marker: string) => {
      expect(u).toBe("https://www.linkedin.com/in/alice-ampere");
      expect(marker).toBe("/voyager/api/");
      return [PROFILE_PAGE];
    });
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/alice-ampere" },
      { browserCaptureAll } as unknown as PlatformContext,
    );
    expect(r!.engine).toBe("native");
    expect(r!.records[0]!.fields.firstName).toBe("Alice");
    expect(checkResultShape(r!)).toEqual([]);
  });

  it("is inert (null) without a browser seam — no account, no data", async () => {
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/alice-ampere" },
      {} as PlatformContext,
    );
    expect(r).toBeNull();
  });

  it("returns null when the URL's route does not produce the requested capability", async () => {
    const browserCaptureAll = vi.fn(async () => [PROFILE_PAGE]);
    const posts = await linkedinProvider.fetch(
      { capability: "posts", url: "https://www.linkedin.com/in/ada" },
      { browserCaptureAll } as unknown as PlatformContext,
    );
    expect(posts).toBeNull();
    expect(browserCaptureAll).not.toHaveBeenCalled();
  });
});
