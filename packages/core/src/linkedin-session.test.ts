import { describe, expect, it, vi } from "vitest";
import { assertNoLinkedInStorageState, isLinkedInDomain, isLinkedInUrl } from "./linkedin-session.js";
import { fetchRenderedHtml, withDrivablePage, buildContextOptions } from "./browser.js";
import { replayApi } from "./api-replay.js";

describe("LinkedIn original-profile boundary", () => {
  it("recognizes all LinkedIn hosts without matching lookalikes", () => {
    for (const host of ["linkedin.com", ".LINKEDIN.com", "www.linkedin.com.", "api.linkedin.com"])
      expect(isLinkedInDomain(host)).toBe(true);
    for (const url of ["https://www.linkedin.com/feed/", "https://linkedin.com./login", "https://fr.linkedin.com/in/a"])
      expect(isLinkedInUrl(url)).toBe(true);
    for (const url of ["https://linkedin.com.attacker.test", "https://notlinkedin.com", "https://linkedin.com@attacker.test/"])
      expect(isLinkedInUrl(url)).toBe(false);
  });
  it.each([
    { cookies: [{ domain: ".linkedin.com", value: "test" }] },
    { cookies: [{ domain: "www.linkedin.com", value: "test" }] },
    { cookies: [{ url: "https://www.linkedin.com/", value: "test" }] },
    { origins: [{ origin: "https://www.linkedin.com", localStorage: [] }] },
  ])("rejects LinkedIn state before any browser opens", async (state) => {
    expect(() => assertNoLinkedInStorageState(state)).toThrow(/current Chrome profile/);
    expect(() => buildContextOptions({ storageState: state })).toThrow(/current Chrome profile/);
    await expect(withDrivablePage({ storageState: state })).rejects.toThrow(/current Chrome profile/);
    await expect(fetchRenderedHtml("https://example.test", { storageState: state as never })).rejects.toThrow(/current Chrome profile/);
  });
  it("rejects opaque state filenames before a browser can load hidden cookies", async () => {
    await expect(withDrivablePage({ storageState: "/tmp/fixture-session.json" })).rejects.toThrow(/inline object/);
  });
  it("allows unrelated session state", () => {
    expect(() => assertNoLinkedInStorageState({ cookies: [{ domain: ".example.test" }], origins: [] })).not.toThrow();
  });
  it("blocks fresh LinkedIn fetch and learned API replay before I/O", async () => {
    await expect(fetchRenderedHtml("https://www.linkedin.com/feed/")).rejects.toThrow(/current Chrome profile/);
    const fetchImpl = vi.fn();
    await expect(replayApi({ url: "https://www.linkedin.com/voyager/api/me", method: "GET", headers: {} }, { fetchImpl }))
      .rejects.toThrow(/current Chrome profile/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
