/**
 * The browser-wide launch switches follow the job: the `--user-agent` default (what
 * service workers report, which the per-context override never reaches) is the job's
 * explicit UA when it has one, and a per-call `stealth: false` launches without the
 * stealth switches. chromium.launch is stubbed to fail so no browser starts.
 */
import { chromium } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../browser.js";
import { DEFAULT_USER_AGENT, withBrowser } from "../browser.js";
import { closeBrowserPools, PlaywrightBackend } from "./playwright.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeBrowserPools();
});

function stubLaunch(): { args: () => string[][] } {
  const spy = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("no browser in this test"));
  return { args: () => spy.mock.calls.map((c) => ((c[0] ?? {}) as { args?: string[] }).args ?? []) };
}

describe("Playwright launch switches follow the job", () => {
  it("an explicit spec.userAgent is the browser-wide --user-agent (service workers agree with the page)", async () => {
    const launch = stubLaunch();
    await expect(new PlaywrightBackend().open({ userAgent: "Custom/9" })).rejects.toThrow();
    expect(launch.args()[0]).toContain("--user-agent=Custom/9");
    expect(launch.args()[0]).not.toContain(`--user-agent=${DEFAULT_USER_AGENT}`);
  });

  it("openDrivable does the same", async () => {
    const launch = stubLaunch();
    await expect(new PlaywrightBackend().openDrivable({ userAgent: "Custom/10" })).rejects.toThrow();
    expect(launch.args()[0]).toContain("--user-agent=Custom/10");
  });

  it("withBrowser honours a per-call stealth:false (no webdriver/UA switches)", async () => {
    const launch = stubLaunch();
    await expect(withBrowser(async () => 1, { stealth: false } as Parameters<typeof withBrowser>[1])).rejects.toThrow();
    const args = launch.args()[0]!;
    expect(args.some((a) => a.includes("AutomationControlled"))).toBe(false);
    expect(args.some((a) => a.startsWith("--user-agent="))).toBe(false);
  });
});
