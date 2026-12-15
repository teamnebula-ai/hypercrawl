import { describe, it, expect, vi } from "vitest";
import { chromiumChannel, headlessMode, launchWithChannelFallback, STEALTH_LAUNCH_ARGS, withStealthLaunchArgs } from "./stealth-launch.js";

describe("withStealthLaunchArgs", () => {
  it("makes webdriver native-false, keeps WebRTC off non-proxied UDP and sets the browser-wide UA", () => {
    const args = withStealthLaunchArgs(["--no-sandbox"], true, "UA/1");
    expect(args).toContain("--no-sandbox");
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(args).toContain("--user-agent=UA/1");
  });

  it("adds nothing with stealth off and never duplicates a caller's switch", () => {
    expect(withStealthLaunchArgs(["--x"], false, "UA")).toEqual(["--x"]);
    const args = withStealthLaunchArgs(["--user-agent=Mine"], true, "UA");
    expect(args.filter((a) => a.startsWith("--user-agent"))).toEqual(["--user-agent=Mine"]);
    expect(withStealthLaunchArgs(withStealthLaunchArgs([], true), true)).toHaveLength(STEALTH_LAUNCH_ARGS.length);
  });
});

describe("chromiumChannel", () => {
  const yes = () => true;
  it("uses the full Chromium build (new headless) when installed", () => {
    expect(chromiumChannel(true, { env: { HYPERCRAWL_HEADLESS_MODE: "new" }, fullChromiumPath: "/c", exists: yes })).toBe("chromium");
  });
  it("falls back to the default headless shell when the full build is missing", () => {
    expect(chromiumChannel(true, { env: {}, fullChromiumPath: "/c", exists: () => false })).toBeUndefined();
    expect(chromiumChannel(true, { env: {}, fullChromiumPath: null, exists: yes })).toBeUndefined();
  });
  it("honours HYPERCRAWL_HEADLESS_MODE=shell and leaves headed runs alone", () => {
    expect(headlessMode({ HYPERCRAWL_HEADLESS_MODE: "shell" })).toBe("shell");
    expect(chromiumChannel(true, { env: { HYPERCRAWL_HEADLESS_MODE: "shell" }, fullChromiumPath: "/c", exists: yes })).toBeUndefined();
    expect(chromiumChannel(false, { env: {}, fullChromiumPath: "/c", exists: yes })).toBeUndefined();
  });
});

describe("chromiumChannel: headless mode default and auto", () => {
  const yes = () => true;
  it("defaults to new (full Chromium everywhere): auto saved only ~0.08 s per browser page live, not worth the stealth loss", () => {
    expect(headlessMode({})).toBe("new");
    expect(chromiumChannel(true, { env: {}, fullChromiumPath: "/c", exists: yes, purpose: "anonymous" })).toBe("chromium");
  });
  it("auto (opt-in): anonymous crawls take the headless shell, sessions the full build", () => {
    const env = { HYPERCRAWL_HEADLESS_MODE: "auto" };
    expect(headlessMode(env)).toBe("auto");
    expect(chromiumChannel(true, { env, fullChromiumPath: "/c", exists: yes, purpose: "anonymous" })).toBeUndefined();
    expect(chromiumChannel(true, { env, fullChromiumPath: "/c", exists: yes, purpose: "session" })).toBe("chromium");
  });
  it("new and shell force one build for every purpose", () => {
    const env = (m: string) => ({ HYPERCRAWL_HEADLESS_MODE: m });
    expect(chromiumChannel(true, { env: env("new"), fullChromiumPath: "/c", exists: yes, purpose: "anonymous" })).toBe("chromium");
    expect(chromiumChannel(true, { env: env("shell"), fullChromiumPath: "/c", exists: yes, purpose: "session" })).toBeUndefined();
  });
});

describe("launchWithChannelFallback", () => {
  it("retries without the channel when the channel cannot start", async () => {
    const launch = vi.fn(async (o: { channel?: string }) => {
      if (o.channel) throw new Error("Executable doesn't exist");
      return "browser";
    });
    await expect(launchWithChannelFallback(launch, { headless: true, args: [], channel: "chromium" })).resolves.toBe("browser");
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls[1]![0]).not.toHaveProperty("channel");
  });
});
