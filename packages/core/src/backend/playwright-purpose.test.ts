import { describe, expect, it } from "vitest";
import "../browser.js"; // load order: browser -> registry -> backends (avoids the import cycle)
import { openPurpose, poolKey } from "./playwright.js";

// Auto headless mode (HYPERCRAWL_HEADLESS_MODE=auto): an anonymous crawl runs on the fast
// headless shell, a page opened for an account or an interactive session on full Chromium.
describe("Playwright backend launch purpose", () => {
  it("a plain crawl is anonymous", () => {
    expect(openPurpose({}, false)).toBe("anonymous");
  });
  it("a crawl with an account identity or a saved session is a session", () => {
    expect(openPurpose({ storageState: { cookies: [], origins: [] } }, false)).toBe("session");
    expect(openPurpose({ identity: {} as never }, false)).toBe("session");
  });
  it("a drivable page (act / session tools) is always a session", () => {
    expect(openPurpose({}, true)).toBe("session");
  });
  it("under auto, browsers for different purposes never share a pool", () => {
    const env = { HYPERCRAWL_HEADLESS_MODE: "auto" };
    expect(poolKey(true, ["--a"], "anonymous", env)).not.toBe(poolKey(true, ["--a"], "session", env));
  });
  it("under new or shell, purposes share one pool, so the browser cap is not doubled", () => {
    expect(poolKey(true, ["--a"], "anonymous", {})).toBe(poolKey(true, ["--a"], "session", {}));
    const shell = { HYPERCRAWL_HEADLESS_MODE: "shell" };
    expect(poolKey(true, ["--a"], "anonymous", shell)).toBe(poolKey(true, ["--a"], "session", shell));
  });
});
