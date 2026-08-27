import { describe, it, expect, vi, afterEach } from "vitest";
import {
  resolveProviderByUrl,
  resolveProviderById,
  platformFetch,
  platformFetchDefault,
  platformFetchHtml,
  PROVIDERS,
} from "./registry.js";
import { linkedinProvider } from "./providers/linkedin.js";
import type { PlatformProvider, PlatformCapability, PlatformRequest } from "./types.js";

const fake = (id: string, host: string): PlatformProvider => ({
  id,
  capabilities: ["profile"],
  matches: (url) => {
    try {
      return new URL(url).hostname.replace(/^www\./, "") === host;
    } catch {
      return false;
    }
  },
  fetch: async () => ({
    kind: "profile",
    records: [{ id: "r1", fields: { ok: true } }],
    costUsd: 0,
    engine: "native",
  }),
});

/**
 * A fake with CONFIGURABLE capabilities that records every request it received,
 * so a test can prove which capability the URL-addressed entry point asked for.
 * `fake` above always leads with "profile"; the point here is a provider that
 * does not declare "profile" at all (beehiiv is ["posts"], reddit leads "posts").
 */
function fakeWith(opts: {
  id?: string;
  host?: string;
  capabilities: PlatformCapability[];
  html?: string;
  seen?: PlatformRequest[];
}): PlatformProvider {
  const host = opts.host ?? "demo.com";
  return {
    id: opts.id ?? "demo",
    capabilities: opts.capabilities,
    matches: (url) => {
      try {
        return new URL(url).hostname.replace(/^www\./, "") === host;
      } catch {
        return false;
      }
    },
    fetch: async (req) => {
      opts.seen?.push(req);
      return {
        kind: req.capability,
        records: [{ id: "r1", fields: { ok: true } }],
        html: opts.html,
        costUsd: 0,
        engine: "native",
      };
    },
  };
}

describe("registry resolution", () => {
  it("resolves a provider by URL host, ignoring www", () => {
    const p = [fake("demo", "demo.com")];
    expect(resolveProviderByUrl("https://www.demo.com/x", p)?.id).toBe("demo");
    expect(resolveProviderByUrl("https://demo.com/x", p)?.id).toBe("demo");
  });

  it("returns null for an unmatched host or a malformed URL", () => {
    const p = [fake("demo", "demo.com")];
    expect(resolveProviderByUrl("https://other.com/x", p)).toBeNull();
    expect(resolveProviderByUrl("not a url", p)).toBeNull();
  });

  it("resolves a provider by id for direct addressing", () => {
    const p = [fake("demo", "demo.com")];
    expect(resolveProviderById("demo", p)?.id).toBe("demo");
    expect(resolveProviderById("missing", p)).toBeNull();
  });

  it("ships a default provider list", () => {
    expect(Array.isArray(PROVIDERS)).toBe(true);
  });
});

describe("platformFetch", () => {
  it("routes a URL request to the matching provider", async () => {
    const p = [fake("demo", "demo.com")];
    const r = await platformFetch(
      { capability: "profile", url: "https://demo.com/a" },
      {},
      p,
    );
    expect(r?.records[0]?.id).toBe("r1");
    expect(r?.engine).toBe("native");
  });

  it("routes a direct request by platform id when no URL is given", async () => {
    const p = [fake("demo", "demo.com")];
    const r = await platformFetch(
      { capability: "profile", input: { platform: "demo" } },
      {},
      p,
    );
    expect(r?.records).toHaveLength(1);
  });

  it("returns null when nothing matches", async () => {
    const p = [fake("demo", "demo.com")];
    expect(
      await platformFetch({ capability: "profile", url: "https://x.com/a" }, {}, p),
    ).toBeNull();
  });

  it("returns null when the provider does not declare the capability", async () => {
    const p = [fake("demo", "demo.com")];
    const spy = vi.spyOn(p[0]!, "fetch");
    const r = await platformFetch(
      { capability: "comments", url: "https://demo.com/a" },
      {},
      p,
    );
    expect(r).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("platformFetchDefault", () => {
  it("asks for the provider's OWN first capability, so a non-'profile' provider is reachable by URL", async () => {
    // Regression guard: rung 6 used to hardcode capability "profile", which made
    // every provider that does not declare it (beehiiv ["posts"], reddit
    // ["posts","search","comments"]) silently return null and be skipped.
    const seen: PlatformRequest[] = [];
    const p = [fakeWith({ id: "postsy", capabilities: ["posts"], seen })];
    const r = await platformFetchDefault("https://demo.com/a", {}, p);
    expect(seen[0]?.capability).toBe("posts");
    expect(r?.kind).toBe("posts");
    expect(r?.records).toHaveLength(1);
  });

  it("uses the FIRST capability when a provider declares several", async () => {
    const seen: PlatformRequest[] = [];
    const p = [fakeWith({ capabilities: ["posts", "search", "comments"], seen })];
    await platformFetchDefault("https://demo.com/a", {}, p);
    expect(seen[0]?.capability).toBe("posts");
  });

  it("returns null for an unmatched host (skip, not fail)", async () => {
    const p = [fakeWith({ capabilities: ["posts"] })];
    expect(await platformFetchDefault("https://other.com/a", {}, p)).toBeNull();
  });
});

/**
 * Regression: capabilities[0] is a GUESS about what a URL means, and for a
 * provider that routes by URL shape the guess is wrong. LinkedIn leads with
 * "profile", so a URL-addressed fetch asked EVERY linkedin.com URL for
 * "profile" — and /company/<slug>, /company/<slug>/posts and
 * /in/<slug>/recent-activity/* each route to a different capability, so the
 * provider's own route guard returned null. Because linkedin declares
 * shortCircuits, the acquire ladder is sliced to rung 6 alone, so that null is
 * a HARD FAILURE with nothing left to climb to.
 *
 * These run the REAL linkedinProvider (network mocked via ctx.fetch) and assert
 * on the capability its fetch actually RECEIVED — a non-null result alone would
 * not prove the registry stopped guessing.
 */
describe("platformFetchDefault asks the real linkedinProvider which capability a URL means", () => {
  const okJson = (items: unknown): Response =>
    ({ ok: true, status: 200, json: async () => items }) as unknown as Response;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runReal(url: string, items: unknown) {
    const net = vi.fn().mockResolvedValue(okJson(items));
    const asked = vi.spyOn(linkedinProvider, "fetch");
    const result = await platformFetchDefault(
      url,
      { apifyToken: "T", fetch: net as unknown as typeof fetch },
      [linkedinProvider],
    );
    return { result, net, capability: asked.mock.calls[0]?.[0].capability };
  }

  it("requests 'company' for /company/<slug>", async () => {
    const url = "https://www.linkedin.com/company/acme";
    const { result, capability } = await runReal(url, [{ name: "Acme", linkedinUrl: url }]);
    expect(capability).toBe("company");
    expect(result).not.toBeNull();
    expect(result!.kind).toBe("company");
    expect(result!.records).toHaveLength(1);
  });

  it("requests 'posts' for /company/<slug>/posts", async () => {
    const url = "https://www.linkedin.com/company/acme/posts";
    const { result, capability } = await runReal(url, [{ text: "hi", url: "https://p/1" }]);
    expect(capability).toBe("posts");
    expect(result).not.toBeNull();
    expect(result!.kind).toBe("posts");
    expect(result!.engine).toBe("apify:harvestapi~linkedin-company-posts");
  });

  it("requests 'posts' for /in/<slug>/recent-activity/all", async () => {
    const url = "https://www.linkedin.com/in/ada/recent-activity/all";
    const { result, capability } = await runReal(url, [{ text: "hi", url: "https://p/1" }]);
    expect(capability).toBe("posts");
    expect(result).not.toBeNull();
    expect(result!.kind).toBe("posts");
    expect(result!.engine).toBe("apify:harvestapi~linkedin-profile-posts");
  });

  it("still requests 'profile' for a bare /in/<slug>", async () => {
    const url = "https://www.linkedin.com/in/ada";
    const { result, capability } = await runReal(url, [{ firstName: "Ada", linkedinUrl: url }]);
    expect(capability).toBe("profile");
    expect(result).not.toBeNull();
    expect(result!.kind).toBe("profile");
  });

  it("returns null for an unroutable LinkedIn URL, without billing an actor call", async () => {
    const { result, net, capability } = await runReal("https://www.linkedin.com/feed/update/123", []);
    expect(result).toBeNull();
    // capabilityForUrl said null, so fetch was never even reached.
    expect(capability).toBeUndefined();
    expect(net).not.toHaveBeenCalled();
  });

  it("carries the same fix into platformFetchHtml (it delegates, not duplicates)", async () => {
    const url = "https://www.linkedin.com/company/acme";
    const net = vi.fn().mockResolvedValue(okJson([{ name: "Acme", linkedinUrl: url }]));
    const html = await platformFetchHtml(
      url,
      { apifyToken: "T", fetch: net as unknown as typeof fetch },
      [linkedinProvider],
    );
    expect(html).toContain("<h1>Acme</h1>");
  });
});

describe("platformFetchHtml", () => {
  it("returns the provider's html rendering", async () => {
    const p = [fakeWith({ capabilities: ["posts"], html: "<h1>hi</h1>" })];
    expect(await platformFetchHtml("https://demo.com/a", {}, p)).toBe("<h1>hi</h1>");
  });

  it("returns null when the provider supplies no html", async () => {
    const p = [fakeWith({ capabilities: ["posts"] })];
    expect(await platformFetchHtml("https://demo.com/a", {}, p)).toBeNull();
  });

  it("returns null for an unmatched host", async () => {
    const p = [fakeWith({ capabilities: ["posts"] })];
    expect(await platformFetchHtml("https://other.com/a", {}, p)).toBeNull();
  });
});
