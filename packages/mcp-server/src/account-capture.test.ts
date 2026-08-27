import { describe, it, expect } from "vitest";
import { accountPlatformForUrl } from "./account-capture.js";

describe("accountPlatformForUrl", () => {
  it("maps account-backed hosts (www-stripped) to platform ids", () => {
    expect(accountPlatformForUrl("https://www.instagram.com/nasa/")).toBe("instagram");
    expect(accountPlatformForUrl("https://instagram.com/nasa")).toBe("instagram");
    expect(accountPlatformForUrl("https://x.com/nasa")).toBe("x");
    expect(accountPlatformForUrl("https://twitter.com/nasa")).toBe("x");
    expect(accountPlatformForUrl("https://www.facebook.com/nasa")).toBe("facebook");
    expect(accountPlatformForUrl("https://www.linkedin.com/in/x")).toBe("linkedin");
    // TikTok works anonymously but is enrollable + probe-verifiable, so a pooled
    // account is honored when one exists (falls back to anonymous otherwise).
    expect(accountPlatformForUrl("https://www.tiktok.com/@nasa")).toBe("tiktok");
  });
  it("returns null for unknown / non-account hosts", () => {
    expect(accountPlatformForUrl("https://example.com/x")).toBeNull();
    expect(accountPlatformForUrl("not a url")).toBeNull();
  });
});
