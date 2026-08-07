import { describe, it, expect, vi } from "vitest";
import {
  resolveProviderByUrl,
  resolveProviderById,
  platformFetch,
  PROVIDERS,
} from "./registry.js";
import type { PlatformProvider } from "./types.js";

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
