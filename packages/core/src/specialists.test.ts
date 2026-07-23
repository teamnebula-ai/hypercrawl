import { describe, it, expect, vi } from "vitest";
import { resolveSpecialist, specialistFetch } from "./specialists.js";

const okJson = (items: unknown): Response =>
  ({ ok: true, status: 200, json: async () => items }) as unknown as Response;

describe("resolveSpecialist", () => {
  it("matches LinkedIn hosts (incl. www and subdomains)", () => {
    expect(resolveSpecialist("https://www.linkedin.com/in/abrivus")?.name).toBe("linkedin-apify");
    expect(resolveSpecialist("https://linkedin.com/in/x")?.name).toBe("linkedin-apify");
    expect(resolveSpecialist("https://de.linkedin.com/in/y")?.name).toBe("linkedin-apify");
  });

  it("does not match non-LinkedIn hosts", () => {
    expect(resolveSpecialist("https://example.com")).toBeNull();
    expect(resolveSpecialist("https://notlinkedin.com.evil.com/in/x")).toBeNull();
    expect(resolveSpecialist("not a url")).toBeNull();
  });
});

describe("specialistFetch (LinkedIn -> Apify)", () => {
  it("returns null when no specialist handles the domain", async () => {
    const fetchImpl = vi.fn();
    const r = await specialistFetch("https://example.com/page", { apifyToken: "T", fetch: fetchImpl as unknown as typeof fetch });
    expect(r).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is inert (returns null) for LinkedIn when no Apify token is configured", async () => {
    const fetchImpl = vi.fn();
    const r = await specialistFetch("https://www.linkedin.com/in/abrivus", { fetch: fetchImpl as unknown as typeof fetch });
    expect(r).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns null for unhandled LinkedIn paths (search) so the normal cascade runs", async () => {
    const fetchImpl = vi.fn();
    const r = await specialistFetch("https://www.linkedin.com/search/results/people/?keywords=x", {
      apifyToken: "T",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is inert (returns null) for company/company-posts/activity URLs with no Apify token", async () => {
    const fetchImpl = vi.fn();
    for (const url of [
      "https://www.linkedin.com/company/rivus",
      "https://www.linkedin.com/company/rivus/posts",
      "https://www.linkedin.com/in/abrivus/recent-activity/all/",
    ]) {
      const r = await specialistFetch(url, { fetch: fetchImpl as unknown as typeof fetch });
      expect(r).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("scrapes a profile via Apify and renders semantic HTML the pipeline can consume", async () => {
    const profile = {
      firstName: "Andrés",
      lastName: "Birlain",
      headline: "CEO RIVUS",
      linkedinUrl: "https://www.linkedin.com/in/abrivus",
      followerCount: 7666,
      location: { linkedinText: "Mexico" },
      about: "Building regenerative water systems.",
      experience: [{ position: "CEO", companyName: "RIVUS", duration: "3 yrs" }],
      education: [{ degree: "BSc", schoolName: "Tecnológico de Monterrey" }],
    };
    const fetchImpl = vi.fn(async (_u: string) => okJson([profile]));
    const html = await specialistFetch("https://www.linkedin.com/in/abrivus", {
      apifyToken: "APIFYTOKEN",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(html).not.toBeNull();
    expect(html).toContain("<h1>Andrés Birlain</h1>");
    expect(html).toContain("CEO RIVUS");
    expect(html).toContain("Followers: 7666");
    expect(html).toContain("CEO at RIVUS (3 yrs)");
    expect(html).toContain("Tecnológico de Monterrey");
    // Apify endpoint + token + profile actor were used.
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("harvestapi~linkedin-profile-scraper");
    expect(calledUrl).toContain("token=APIFYTOKEN");
  });

  it("returns null (never throws) when Apify returns an empty dataset", async () => {
    const fetchImpl = vi.fn(async () => okJson([]));
    const r = await specialistFetch("https://www.linkedin.com/in/ghost", {
      apifyToken: "T",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
  });

  it("routes /company/<slug> to the company actor and renders name/website/employees", async () => {
    const company = {
      name: "RIVUS",
      tagline: "Regenerative water",
      description: "We build regenerative water systems.",
      website: "https://rivus.example",
      employeeCount: 42,
      followerCount: 12000,
      industries: [{ name: "Environmental Services" }],
      locations: [{ parsed: { text: "Mexico City" }, headquarter: true }],
      specialities: ["Water", "Regeneration"],
      foundedOn: { year: 2019 },
      linkedinUrl: "https://www.linkedin.com/company/rivus",
    };
    const fetchImpl = vi.fn(async (_u: string, _init: RequestInit) => okJson([company]));
    const html = await specialistFetch("https://www.linkedin.com/company/rivus", {
      apifyToken: "APIFYTOKEN",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(html).not.toBeNull();
    expect(html).toContain("<h1>RIVUS</h1>");
    expect(html).toContain("Website: https://rivus.example");
    expect(html).toContain("Employees: 42");
    expect(html).toContain("Founded: 2019");
    expect(html).toContain("HQ: Mexico City");
    expect(html).toContain("<h2>Specialties</h2>");
    expect(html).toContain("<li>Water</li>");
    // Company actor + company-shaped body were used.
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("harvestapi~linkedin-company");
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(body).toEqual({ companies: ["https://www.linkedin.com/company/rivus"] });
  });

  it("routes /company/<slug>/posts to the company-posts actor and renders bodies+links", async () => {
    const posts = [
      {
        text: "We just launched our new pilot in Oaxaca.",
        url: "https://www.linkedin.com/feed/update/1",
        reactionsCount: 88,
        commentsCount: 12,
      },
      { content: "Hiring hydrologists.", postUrl: "https://www.linkedin.com/feed/update/2" },
    ];
    const fetchImpl = vi.fn(async (_u: string, _init: RequestInit) => okJson(posts));
    const html = await specialistFetch("https://www.linkedin.com/company/rivus/posts", {
      apifyToken: "APIFYTOKEN",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(html).not.toBeNull();
    expect(html).toContain("<h1>Posts</h1>");
    expect(html).toContain("We just launched our new pilot in Oaxaca.");
    expect(html).toContain('<a href="https://www.linkedin.com/feed/update/1">');
    expect(html).toContain("88 reactions · 12 comments");
    expect(html).toContain("Hiring hydrologists.");
    // Company-posts actor + targetUrls body were used.
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("harvestapi~linkedin-company-posts");
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(body).toEqual({
      targetUrls: ["https://www.linkedin.com/company/rivus/posts"],
      maxPosts: 20,
    });
  });

  it("escapes link attributes and omits executable URL schemes", async () => {
    const posts = [
      {
        text: "Quoted link",
        url: 'https://example.test/path?value="quoted"&other=1',
      },
      {
        text: "Executable link",
        url: 'javascript:alert("owned")',
      },
    ];
    const fetchImpl = vi.fn(async () => okJson(posts));

    const html = await specialistFetch(
      "https://www.linkedin.com/company/rivus/posts",
      { apifyToken: "T", fetch: fetchImpl as unknown as typeof fetch },
    );

    expect(html).toContain(
      'href="https://example.test/path?value=%22quoted%22&amp;other=1"',
    );
    expect(html).not.toContain("javascript:");
    expect(html).toContain("Executable link");
  });

  it("routes /in/<slug>/recent-activity to profile-posts with the BASE profile url", async () => {
    const posts = [{ commentary: "A note about regenerative design.", linkedinUrl: "https://x/3" }];
    const fetchImpl = vi.fn(async (_u: string, _init: RequestInit) => okJson(posts));
    const html = await specialistFetch(
      "https://www.linkedin.com/in/abrivus/recent-activity/all/",
      { apifyToken: "APIFYTOKEN", fetch: fetchImpl as unknown as typeof fetch },
    );
    expect(html).not.toBeNull();
    expect(html).toContain("<h1>Posts</h1>");
    expect(html).toContain("A note about regenerative design.");
    // Profile-posts actor + BASE profile url (suffix stripped) were used.
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("harvestapi~linkedin-profile-posts");
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(body).toEqual({
      targetUrls: ["https://www.linkedin.com/in/abrivus"],
      maxPosts: 20,
    });
  });

  it("routes a real recent-activity sub-path (/shares) to profile-posts, not just /all", async () => {
    // The activity route must accept every recent-activity sub-tab LinkedIn
    // serves (all/shares/comments/reactions), not only /all — a boundary anchor
    // must not narrow the route to a single suffix.
    const posts = [{ commentary: "Sharing a milestone.", linkedinUrl: "https://x/9" }];
    const fetchImpl = vi.fn(async (_u: string, _init: RequestInit) => okJson(posts));
    const html = await specialistFetch(
      "https://www.linkedin.com/in/abrivus/recent-activity/shares/",
      { apifyToken: "APIFYTOKEN", fetch: fetchImpl as unknown as typeof fetch },
    );
    expect(html).toContain("Sharing a milestone.");
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("harvestapi~linkedin-profile-posts");
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(body.targetUrls).toEqual(["https://www.linkedin.com/in/abrivus"]);
  });

  it("does NOT route a hyphen-suffixed recent-activity path (over-match) to profile-posts", async () => {
    // `/in/<slug>/recent-activity-<suffix>` is NOT a recent-activity tab; the
    // route regex must be boundary-anchored (like its /company and bare /in
    // siblings) so this falls through to the normal cascade instead of silently
    // fetching the base profile's posts.
    const fetchImpl = vi.fn();
    const html = await specialistFetch(
      "https://www.linkedin.com/in/abrivus/recent-activity-summary",
      { apifyToken: "APIFYTOKEN", fetch: fetchImpl as unknown as typeof fetch },
    );
    expect(html).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("still routes a bare /in/<slug> through the profile actor", async () => {
    const fetchImpl = vi.fn(async (_u: string, _init: RequestInit) => okJson([{ name: "Someone" }]));
    const html = await specialistFetch("https://www.linkedin.com/in/abrivus", {
      apifyToken: "T",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(html).toContain("<h1>Someone</h1>");
    const calledUrl = fetchImpl.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("harvestapi~linkedin-profile-scraper");
    const body = JSON.parse((fetchImpl.mock.calls[0]![1] as { body: string }).body);
    expect(body.queries).toEqual(["https://www.linkedin.com/in/abrivus"]);
  });
});
