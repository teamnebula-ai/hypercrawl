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

  it("returns null for non-profile LinkedIn URLs (company/posts fall through)", async () => {
    const fetchImpl = vi.fn();
    const r = await specialistFetch("https://www.linkedin.com/company/rivus", {
      apifyToken: "T",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toBeNull();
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
});
