import { describe, expect, it, vi } from "vitest";
import {
  PATH_B_BLOCK_RESOURCES,
  applyResourceBlocking,
  blockedResourceUrlPatterns,
  resolveBlockedResources,
} from "./browser.js";

describe("resolveBlockedResources", () => {
  it("prefers an explicit list over the env", () => {
    expect(resolveBlockedResources(["image"], { HYPERCRAWL_BLOCK_RESOURCES: "font,media" })).toEqual(["image"]);
  });

  it("parses the env when no explicit list is given", () => {
    expect(resolveBlockedResources(undefined, { HYPERCRAWL_BLOCK_RESOURCES: " image , font " })).toEqual([
      "image",
      "font",
    ]);
  });

  it("stays empty when neither is set", () => {
    expect(resolveBlockedResources(undefined, {})).toEqual([]);
  });
});

describe("blockedResourceUrlPatterns", () => {
  it("maps Path-B types to CDN-heavy URL patterns", () => {
    const urls = blockedResourceUrlPatterns([...PATH_B_BLOCK_RESOURCES]);
    expect(urls).toEqual(expect.arrayContaining(["*.jpg*", "*.woff*", "*.mp4*", "*pbs.twimg.com*", "*media.licdn.com*"]));
    expect(urls.some((u) => u.includes(".css"))).toBe(false);
  });

  it("includes stylesheet patterns only when asked", () => {
    expect(blockedResourceUrlPatterns(["stylesheet"])).toEqual(["*.css*"]);
  });
});

describe("applyResourceBlocking", () => {
  it("is a no-op for an empty list", async () => {
    const route = vi.fn();
    await applyResourceBlocking({ route }, []);
    expect(route).not.toHaveBeenCalled();
  });

  it("uses Playwright page.route when available", async () => {
    const route = vi.fn(async (_url: string, handler: (r: {
      request(): { resourceType(): string };
      abort(): Promise<void>;
      continue(): Promise<void>;
    }) => void) => {
      const abort = vi.fn(async () => undefined);
      const cont = vi.fn(async () => undefined);
      handler({ request: () => ({ resourceType: () => "image" }), abort, continue: cont });
      expect(abort).toHaveBeenCalledOnce();
      expect(cont).not.toHaveBeenCalled();
      handler({ request: () => ({ resourceType: () => "xhr" }), abort, continue: cont });
      expect(cont).toHaveBeenCalledOnce();
    });
    await applyResourceBlocking({ route }, ["image", "font"]);
    expect(route).toHaveBeenCalledWith("**/*", expect.any(Function));
  });

  it("uses CDP Network.setBlockedURLs on a Puppeteer page", async () => {
    const send = vi.fn(async () => null);
    const page = { createCDPSession: async () => ({ send }) };
    await applyResourceBlocking(page, ["image", "font", "media"]);
    expect(send).toHaveBeenCalledWith("Network.enable");
    expect(send).toHaveBeenCalledWith("Network.setBlockedURLs", {
      urls: expect.arrayContaining(["*.jpg*", "*.woff*", "*.mp4*"]),
    });
  });

  it("does not throw when CDP setup fails", async () => {
    const page = { createCDPSession: async () => { throw new Error("no cdp"); } };
    await expect(applyResourceBlocking(page, ["image"])).resolves.toBeUndefined();
  });
});
