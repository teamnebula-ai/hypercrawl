/**
 * openVideoFramePage releases the frame browser when the caller has stopped waiting. The crawl
 * gives up on frame capture at its page deadline; a browser that comes up after that must be
 * closed, not left open with nobody to close it, and the navigation gets only the time left.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  open: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock("@hypercrawl/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hypercrawl/core")>()),
  withDrivablePage: () => state.open!(),
}));

import { openVideoFramePage } from "./crawl-video.js";

afterEach(() => {
  state.open = undefined;
});

function fakeDrivable() {
  const calls = { closed: 0, gotoTimeouts: [] as number[] };
  const drivable = {
    page: {
      goto: async (_u: string, o: { timeout: number }) => void calls.gotoTimeouts.push(o.timeout),
      evaluate: async () => 0,
      locator: () => ({ first: () => ({ screenshot: async () => Buffer.from("png") }) }),
      screenshot: async () => Buffer.from("png"),
    },
    close: async () => void calls.closed++,
  };
  return { drivable, calls };
}

describe("openVideoFramePage", () => {
  it("closes a frame browser that comes up after the caller gave up, and rejects", async () => {
    const { drivable, calls } = fakeDrivable();
    let release!: () => void;
    state.open = () => new Promise((r) => (release = () => r(drivable)));
    const ac = new AbortController();
    const opening = openVideoFramePage("https://shop.example.com/p", { signal: ac.signal });
    ac.abort();
    release();
    await expect(opening).rejects.toThrow(/abort/i);
    expect(calls.closed).toBe(1);
    expect(calls.gotoTimeouts).toEqual([]);
  });

  it("gives the navigation only the time it is handed", async () => {
    const { drivable, calls } = fakeDrivable();
    state.open = async () => drivable;
    const h = await openVideoFramePage("https://shop.example.com/p", { timeoutMs: 1_234 });
    expect(calls.gotoTimeouts).toEqual([1_234]);
    await h.close();
    expect(calls.closed).toBe(1);
  });
});
