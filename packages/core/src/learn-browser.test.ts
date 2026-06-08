import { describe, it, expect, vi } from "vitest";
import { makeLearnApi, type RecordingHandle } from "./learn-browser.js";
import type { CapturedResponse } from "./network.js";

/** A fake RecordingHandle that exposes spies + a `closed` flag for assertions. */
function fakeHandle(captured: CapturedResponse[]): RecordingHandle & { closed: boolean } {
  const h = {
    recorder: { captured, stop: vi.fn(async () => {}) },
    navigate: vi.fn(async (_url: string) => {}),
    settle: vi.fn(async (_ms: number) => {}),
    closed: false,
    close: vi.fn(),
  } as unknown as RecordingHandle & { closed: boolean };
  (h.close as ReturnType<typeof vi.fn>).mockImplementation(async () => {
    (h as { closed: boolean }).closed = true;
  });
  return h;
}

describe("makeLearnApi", () => {
  it("navigates, settles, stops, and distills a CapturedRequest from the data response", async () => {
    const captured: CapturedResponse[] = [
      {
        url: "https://api.x.com/products?q=1",
        method: "GET",
        status: 200,
        contentType: "application/json",
        resourceType: "fetch",
        body: { items: ["WIDGET-42"] },
      },
    ];
    const h = fakeHandle(captured);
    const learn = makeLearnApi(async () => h, { settleMs: 10 });

    const req = await learn("https://x.com/products", "WIDGET-42");

    expect(req).toEqual({ url: "https://api.x.com/products?q=1", method: "GET", headers: {} });
    expect(h.navigate).toHaveBeenCalledWith("https://x.com/products");
    expect(h.settle).toHaveBeenCalledWith(10);
    expect(h.recorder.stop).toHaveBeenCalled();
    expect(h.closed).toBe(true);
  });

  it("returns null and still closes when no captured response carries the needle", async () => {
    const h = fakeHandle([]);
    const learn = makeLearnApi(async () => h);

    const req = await learn("https://x.com/p", "NOPE");

    expect(req).toBeNull();
    expect(h.closed).toBe(true);
  });

  it("closes the session even when navigation throws", async () => {
    const h = fakeHandle([]);
    (h as { navigate: unknown }).navigate = vi.fn(async () => {
      throw new Error("nav fail");
    });
    const learn = makeLearnApi(async () => h);

    await expect(learn("https://x.com", "x")).rejects.toThrow("nav fail");
    expect(h.closed).toBe(true);
  });
});
