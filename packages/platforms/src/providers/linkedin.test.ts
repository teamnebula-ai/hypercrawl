import { describe, it, expect, vi } from "vitest";
import { linkedinProvider, classifyLinkedin } from "./linkedin.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";

const okJson = (items: unknown): Response =>
  ({ ok: true, status: 200, json: async () => items }) as unknown as Response;

describe("linkedinProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(linkedinProvider)).toEqual([]);
  });
});

describe("classifyLinkedin", () => {
  it("routes bare profiles, companies, and post tabs", () => {
    expect(classifyLinkedin("https://www.linkedin.com/in/abrivus")?.kind).toBe("profile");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme")?.kind).toBe("company");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme/posts")?.kind).toBe(
      "company-posts",
    );
    expect(
      classifyLinkedin("https://www.linkedin.com/in/abrivus/recent-activity/all")?.kind,
    ).toBe("profile-posts");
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
});
