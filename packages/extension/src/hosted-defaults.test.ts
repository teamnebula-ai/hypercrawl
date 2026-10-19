import { describe, expect, it, vi } from "vitest";
// @ts-expect-error The unpacked extension is plain JavaScript.
import { applyHostedDefaults } from "./hosted-defaults.js";

function storage(initial: Record<string, unknown> = {}) {
  const state = { ...initial };
  return {
    state,
    get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.filter(k => k in state).map(k => [k, state[k]]))),
    set: vi.fn(async (v: Record<string, unknown>) => void Object.assign(state, v)),
  };
}
const getURL = (p: string) => `chrome-extension://id/${p}`;
const reply = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }));

describe("hosted defaults from the installer", () => {
  it("fills empty settings from hosted.json, so Save goes to the hosted server", async () => {
    const s = storage();
    const fetchFn = reply({ serverUrl: "https://crawl.example.com/mcp", apiKey: "hc_test" });
    expect(await applyHostedDefaults({ storage: s, getURL, fetchFn })).toBe(true);
    expect(fetchFn).toHaveBeenCalledWith("chrome-extension://id/hosted.json");
    expect(s.state).toEqual({ serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
  });

  it("never overwrites settings the person set", async () => {
    const s = storage({ serverUrl: "https://mine.example.com" });
    const fetchFn = reply({ serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
    expect(await applyHostedDefaults({ storage: s, getURL, fetchFn })).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(s.set).not.toHaveBeenCalled();
  });

  it.each([
    ["no file", reply(null, false)],
    ["a fetch error", vi.fn(async () => { throw new Error("not found"); })],
    ["an http URL", reply({ serverUrl: "http://crawl.example.com", apiKey: "hc_test" })],
    ["no key", reply({ serverUrl: "https://crawl.example.com" })],
  ])("changes nothing on %s", async (_label, fetchFn) => {
    const s = storage();
    expect(await applyHostedDefaults({ storage: s, getURL, fetchFn })).toBe(false);
    expect(s.set).not.toHaveBeenCalled();
  });
});
