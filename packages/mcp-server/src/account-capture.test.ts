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
  });
  it("returns null for platforms that work anonymously or unknown hosts", () => {
    expect(accountPlatformForUrl("https://www.tiktok.com/@nasa")).toBeNull();
    expect(accountPlatformForUrl("https://example.com/x")).toBeNull();
    expect(accountPlatformForUrl("not a url")).toBeNull();
  });
});
