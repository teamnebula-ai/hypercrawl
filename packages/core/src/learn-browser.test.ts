import { describe, it, expect, vi } from "vitest";
import { makeLearnApi, makeSinglePassLearn, type RecordingHandle } from "./learn-browser.js";
import type { CapturedResponse } from "./network.js";

/** A fake RecordingHandle that exposes spies + a `closed` flag for assertions. */
function fakeHandle(
  captured: CapturedResponse[],
  html = "<html></html>",
): RecordingHandle & { closed: boolean } {
  const h = {
    recorder: { captured, stop: vi.fn(async () => {}) },
    navigate: vi.fn(async (_url: string) => {}),
    settle: vi.fn(async (_ms: number) => {}),
    content: vi.fn(async () => html),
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

describe("makeSinglePassLearn", () => {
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

  it("uses ONE pass: fetchHtml opens, records, returns HTML; learnApi reuses the same capture without reopening", async () => {
    const h = fakeHandle(captured, "<html>rendered</html>");
    const open = vi.fn(async () => h);
    const pass = makeSinglePassLearn(open, { settleMs: 5 });

    const html = await pass.fetchHtml("https://x.com/products");
    expect(html).toBe("<html>rendered</html>");
    expect(open).toHaveBeenCalledTimes(1);
    expect(h.navigate).toHaveBeenCalledWith("https://x.com/products");
    expect(h.settle).toHaveBeenCalledWith(5);
    expect(h.recorder.stop).toHaveBeenCalled();
    expect(h.closed).toBe(true);

    // learnApi distills from the cached capture — NO second browser pass.
    const req = await pass.learnApi("https://x.com/products", "WIDGET-42");
    expect(req).toEqual({ url: "https://api.x.com/products?q=1", method: "GET", headers: {} });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("learnApi returns null when fetchHtml never ran for that URL (no cached capture)", async () => {
    const open = vi.fn(async () => fakeHandle(captured));
    const pass = makeSinglePassLearn(open);

    const req = await pass.learnApi("https://x.com/never-fetched", "WIDGET-42");
    expect(req).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("learnApi returns null when the cached capture does not carry the needle", async () => {
    const h = fakeHandle(captured);
    const pass = makeSinglePassLearn(async () => h);

    await pass.fetchHtml("https://x.com/products");
    const req = await pass.learnApi("https://x.com/products", "NOPE");
    expect(req).toBeNull();
  });

  it("closes the session even when navigation throws, and still surfaces the error", async () => {
    const h = fakeHandle(captured);
    (h as { navigate: unknown }).navigate = vi.fn(async () => {
      throw new Error("nav fail");
    });
    const pass = makeSinglePassLearn(async () => h);

    await expect(pass.fetchHtml("https://x.com/products")).rejects.toThrow("nav fail");
    expect(h.closed).toBe(true);
  });
});

describe("settle cap", () => {
  it("defaults the settle cap to 6 s and reads HYPERCRAWL_LEARN_SETTLE_MAX_MS", async () => {
    const prior = process.env.HYPERCRAWL_LEARN_SETTLE_MAX_MS;
    try {
      delete process.env.HYPERCRAWL_LEARN_SETTLE_MAX_MS;
      const h1 = fakeHandle([]);
      await makeLearnApi(async () => h1)("https://x.com/p", "n");
      expect(h1.settle).toHaveBeenCalledWith(6_000);

      process.env.HYPERCRAWL_LEARN_SETTLE_MAX_MS = "3500";
      const h2 = fakeHandle([]);
      await makeSinglePassLearn(async () => h2).fetchHtml("https://x.com/p");
      expect(h2.settle).toHaveBeenCalledWith(3_500);
    } finally {
      if (prior === undefined) delete process.env.HYPERCRAWL_LEARN_SETTLE_MAX_MS;
      else process.env.HYPERCRAWL_LEARN_SETTLE_MAX_MS = prior;
    }
  });
});
