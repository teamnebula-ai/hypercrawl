import { describe, it, expect } from "vitest";
import { captureJsonAfterNavigate, type CaptureablePage, type CapturedResponse } from "./tiktok-capture.js";

/** Fake page that fires the given responses on goto(). */
function fakePage(responses: Array<{ url: string; json: unknown }>): CaptureablePage {
  let cb: ((r: CapturedResponse) => void) | undefined;
  return {
    on(_e, c) {
      cb = c;
    },
    async goto() {
      for (const r of responses) cb?.({ url: () => r.url, json: async () => r.json });
    },
    async waitForTimeout() {},
  };
}

describe("captureJsonAfterNavigate", () => {
  it("returns the first JSON body whose URL contains the marker", async () => {
    const page = fakePage([
      { url: "https://www.tiktok.com/api/user/detail/?x=1", json: { userInfo: {} } },
      { url: "https://www.tiktok.com/api/post/item_list/?y=2", json: { itemList: [{ id: "1" }] } },
    ]);
    const r = await captureJsonAfterNavigate(page, "https://www.tiktok.com/@u", "/api/post/item_list/", {
      tries: 3,
      intervalMs: 0,
    });
    expect(r).toEqual({ itemList: [{ id: "1" }] });
  });

  it("returns null when no response matches the marker", async () => {
    const page = fakePage([{ url: "https://www.tiktok.com/api/other/", json: { nope: true } }]);
    const r = await captureJsonAfterNavigate(page, "https://www.tiktok.com/@u", "/api/post/item_list/", {
      tries: 3,
      intervalMs: 0,
    });
    expect(r).toBeNull();
  });

  it("returns null when nothing is emitted (timeout budget elapses)", async () => {
    const page = fakePage([]);
    const r = await captureJsonAfterNavigate(page, "https://www.tiktok.com/@u", "/api/post/item_list/", {
      tries: 2,
      intervalMs: 0,
    });
    expect(r).toBeNull();
  });

  it("ignores a matching response whose body is not JSON", async () => {
    let cb: ((r: CapturedResponse) => void) | undefined;
    const page: CaptureablePage = {
      on(_e, c) {
        cb = c;
      },
      async goto() {
        cb?.({ url: () => "https://x/api/post/item_list/", json: async () => { throw new Error("not json"); } });
      },
      async waitForTimeout() {},
    };
    const r = await captureJsonAfterNavigate(page, "https://x/@u", "/api/post/item_list/", { tries: 2, intervalMs: 0 });
    expect(r).toBeNull();
  });
});
