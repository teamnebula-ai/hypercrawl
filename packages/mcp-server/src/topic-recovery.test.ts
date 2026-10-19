import { afterEach, describe, expect, it, vi } from "vitest";
import { recoverSerpTopic } from "./topic-recovery.js";
import { SearchMeasurement } from "./search-measurement.js";

const query = "Internet Assigned Numbers Authority example domains";
const original = [
  { title: "Root Zone Database - Internet Assigned Numbers Authority", url: "https://www.iana.org/domains/root/db" },
  { title: "IANA-managed Reserved Domains", url: "https://www.iana.org/domains/reserved", snippet: "Example domains maintained for documentation." },
];
const topic = { title: "Example Domains", url: "https://www.iana.org/help/example-domains" };
afterEach(() => vi.useRealTimers());

describe("bounded publisher topic recovery", () => {
  it("inserts only an exact same-host topic and retains original rows", async () => {
    const fetcher = vi.fn(async (_query: string, _signal: AbortSignal) => JSON.stringify({ results: [
      { ...topic, url: "https://iana.org.evil.test/help/example-domains" },
      { title: "Example domains news", url: "https://www.iana.org/news" }, topic,
    ] }));
    const measurement = new SearchMeasurement();
    const result = await recoverSerpTopic(query, original, 6000, measurement, fetcher);
    expect(result).toEqual({ results: [topic, ...original], addedCount: 1 });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[0]).toBe("site:iana.org example domains");
    expect(measurement.snapshot().providerAttempts[0]).toMatchObject({ provider: "searxng", purpose: "topic_recovery", acceptedCount: 1 });
  });
  it.each([0, -1, NaN, Infinity])("does not retrieve after an invalid or exhausted %s ms budget", async budget => {
    const fetcher = vi.fn();
    expect(await recoverSerpTopic(query, original, budget, new SearchMeasurement(), fetcher)).toEqual({ results: original, addedCount: 0 });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("skips an already present exact page and an ambiguous query", async () => {
    const fetcher = vi.fn();
    await recoverSerpTopic(query, [...original, topic], 6000, new SearchMeasurement(), fetcher);
    await recoverSerpTopic("example domains", original, 6000, new SearchMeasurement(), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(['{"results":[]}', '{"results":[],"unresponsive_engines":[["bing","CAPTCHA"]]}',
    '{"results":[{"title":"Other topic","url":"https://www.iana.org/other"}]}', 'not JSON'])
    ("preserves the answer when supplemental rows are unusable: %s", async body => {
      const result = await recoverSerpTopic(query, original, 6000, new SearchMeasurement(), async () => body);
      expect(result.results).toBe(original);
      expect(result.addedCount).toBe(0);
    });
  it("preserves the answer on transport failure", async () => {
    const measurement = new SearchMeasurement();
    const result = await recoverSerpTopic(query, original, 6000, measurement, async () => { throw new Error("provider down"); });
    expect(result.results).toBe(original);
    expect(measurement.snapshot().providerAttempts[0]?.outcome).toBe("transport_error");
  });
  it("reports only deduplicated additions that survive the original query constraints", async () => {
    const rows = [
      { title: "Reference | Acme M5 Systems", url: "https://acme.test/index" },
      { title: "Acme M5 Systems connection pooling news", url: "https://acme.test/news" },
    ];
    const measurement = new SearchMeasurement();
    const result = await recoverSerpTopic("Acme M5 Systems connection pooling", rows, 6000, measurement,
      async () => JSON.stringify({ results: [{ title: "Connection Pooling", url: "https://acme.test/pooling" }] }));
    expect(result).toEqual({ results: rows, addedCount: 0 });
    expect(measurement.snapshot().providerAttempts[0]).toMatchObject({ outcome: "off_topic", acceptedCount: 0 });
  });
  it.each([50, 3000])("cancels a hanging request at the smaller %s ms remaining/cap budget", async budget => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const promise = recoverSerpTopic(query, original, budget === 3000 ? 10000 : budget, new SearchMeasurement(),
      async (_query, received) => { signal = received; return new Promise<string>(() => {}); });
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await promise).results).toBe(original);
    expect(signal?.aborted).toBe(true);
  });
});
