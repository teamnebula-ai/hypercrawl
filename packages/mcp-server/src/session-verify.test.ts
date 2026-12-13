import { describe, expect, it, vi } from "vitest";
import type { Cookie } from "@hypercrawl/bridge";
import { verifyStoredLogin } from "./session-verify.js";

const cookie: Cookie = { name: "sid", value: "fixture-secret", domain: ".example.com", path: "/" };

function opener(finalUrl: string, fail?: "open" | "goto") {
  const close = vi.fn(async () => {});
  const goto = vi.fn(async () => {
    if (fail === "goto") throw new Error("navigation timed out");
  });
  const open = vi.fn(async () => {
    if (fail === "open") throw new Error("browser unavailable");
    return { page: { goto, url: () => finalUrl }, close };
  });
  return { open, goto, close };
}

describe("verifyStoredLogin", () => {
  it("accepts a page that is not a sign-in page and closes the browser", async () => {
    const fake = opener("https://example.com/home");
    await expect(verifyStoredLogin("example.com", [cookie], fake.open)).resolves.toEqual({ ok: true });
    expect(fake.goto).toHaveBeenCalledWith("https://example.com/", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fake.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(fake.open.mock.calls)).toContain("fixture-secret");
  });

  it("refuses a sign-in page without quoting the final URL or the cookie", async () => {
    const fake = opener("https://www.facebook.com/login.php?token=fixture-secret");
    const verdict = await verifyStoredLogin("facebook.com", [cookie], fake.open);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toMatch(/facebook.com is not signed in/);
      expect(verdict.reason).not.toContain("fixture-secret");
      expect(verdict.reason).not.toContain("login.php");
    }
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("reports an opener or navigation failure and still closes when the page opened", async () => {
    const closed = opener("https://example.com/", "open");
    await expect(verifyStoredLogin("example.com", [cookie], closed.open)).resolves.toEqual({
      ok: false, reason: "verify failed: browser unavailable",
    });
    const nav = opener("https://example.com/", "goto");
    await expect(verifyStoredLogin("example.com", [cookie], nav.open)).resolves.toEqual({
      ok: false, reason: "verify failed: navigation timed out",
    });
    expect(nav.close).toHaveBeenCalledOnce();
  });
});
