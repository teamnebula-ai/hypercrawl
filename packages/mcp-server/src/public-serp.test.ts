import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./public-fetch.js", () => ({ fetchPublicText: vi.fn() }));
import { fetchPublicText } from "./public-fetch.js";
import { tryPublicSerp } from "./public-serp.js";
import { getSerpProvider } from "@hypercrawl/core";

const query = "site:iana.org example domains";
const html = '<li class="b_algo"><h2><a href="https://www.iana.org/help/example-domains">Example Domains</a></h2></li>';
const junk = '<rss><channel><item><link>https://dictionary.test/example</link><title>Example definition</title></item></channel></rss>';
afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

describe("bounded anonymous search routes", () => {
  it("recovers unusable RSS through validated anonymous HTML before using a browser", async () => {
    vi.mocked(fetchPublicText).mockResolvedValueOnce(junk).mockResolvedValueOnce(html);
    const attempts: unknown[] = [];
    expect(await tryPublicSerp(getSerpProvider("bing")!, query, 6000, query, a => attempts.push(a))).toBe(html);
    const urls = vi.mocked(fetchPublicText).mock.calls.map(([url]) => new URL(url));
    expect(urls.map(url => url.searchParams.get("q"))).toEqual([query, query]);
    expect(urls.map(url => url.searchParams.get("format"))).toEqual(["rss", null]);
    expect(attempts).toEqual([
      expect.objectContaining({ provider: "bing", route: "anonymous_primary", outcome: "off_topic", rawCount: 1, acceptedCount: 0 }),
      expect.objectContaining({ provider: "bing", route: "anonymous_html", outcome: "results", rawCount: 1, acceptedCount: 1 }),
    ]);
  });

  it("reserves time for HTML when RSS hangs and aborts the abandoned socket", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let signal: AbortSignal | undefined;
    vi.mocked(fetchPublicText).mockImplementationOnce(async (_url, options) => {
      signal = options?.signal;
      return new Promise<string>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }).mockResolvedValueOnce(html);
    const pending = tryPublicSerp(getSerpProvider("bing")!, query, 400);
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toBe(html);
    expect(signal?.aborted).toBe(true);
    expect(performance.now()).toBe(100);
  });

  it("leaves at least half the provider slice for browser recovery if both HTTP routes hang", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const signals: AbortSignal[] = [];
    vi.mocked(fetchPublicText).mockImplementation(async (_url, options) => {
      if (options?.signal) signals.push(options.signal);
      return new Promise<string>((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const pending = tryPublicSerp(getSerpProvider("bing")!, query, 400);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toBeUndefined();
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(performance.now()).toBe(200);
  });

  it("rejects off-topic rows on both routes and does not reinterpret failure as empty", async () => {
    vi.mocked(fetchPublicText).mockResolvedValue(junk);
    expect(await tryPublicSerp(getSerpProvider("bing")!, query, 6000)).toBeUndefined();
    expect(fetchPublicText).toHaveBeenCalledTimes(2);
  });

  it("never calls an endpoint with no budget or a configured JSON provider", async () => {
    expect(await tryPublicSerp(getSerpProvider("bing")!, query, 0)).toBeUndefined();
    expect(await tryPublicSerp({ ...getSerpProvider("searxng")!, publicSearchUrl: () => "https://unused.test/" }, query, 6000)).toBeUndefined();
    expect(fetchPublicText).not.toHaveBeenCalled();
  });
});
