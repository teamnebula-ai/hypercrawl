import { describe, it, expect, vi } from "vitest";
import {
  resolveProviderByUrl,
  resolveProviderById,
  platformFetch,
  platformFetchDefault,
  platformFetchHtml,
  PROVIDERS,
} from "./registry.js";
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
