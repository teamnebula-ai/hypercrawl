import { beforeEach, describe, expect, it } from "vitest";
import { __resetDataPathObservations } from "@hypercrawl/core";
import { recordSearxngAttempt, searxngNodeUrl, searxngUpstreamHealth, validSearxngResponse } from "./searxng-health.js";

const node = "https://sx.test/prefix";
const body = JSON.stringify({ results: [{ url: "https://example.com/", title: "Banana", content: "Banana reference" }] });
const record = (extra: Partial<Parameters<typeof recordSearxngAttempt>[0]> = {}) =>
  recordSearxngAttempt({ configuredBaseUrl: node, requestedBaseUrl: node, body, now: 1_000, ...extra });

describe("configured SearXNG real-work observations", () => {
  beforeEach(__resetDataPathObservations);

  it("keeps absent, unconfigured and invalid node identities distinct", () => {
    expect(searxngUpstreamHealth(node).status).toBe("unknown");
    expect(searxngUpstreamHealth(undefined).status).toBe("unconfigured");
    expect(searxngUpstreamHealth("not a URL").status).toBe("down");
    expect(searxngNodeUrl("HTTPS://SX.test:443/prefix/")).toBe(node);
    expect(searxngNodeUrl("https://user:secret@sx.test")).toBeUndefined();
    expect(searxngNodeUrl("https://sx.test?api_key=secret")).toBeUndefined();
    expect(searxngNodeUrl("https://sx.test#secret")).toBeUndefined();
  });

  it("records actual same-node work and expires it without another request", () => {
    record({ requestedBaseUrl: `${node}/` });
    expect(searxngUpstreamHealth(node, 1_001)).toMatchObject({ status: "ok", checkedAt: 1_000 });
    expect(searxngUpstreamHealth(node, 601_001).status).toBe("unknown");
  });

  it.each(["https://other.test/prefix", "https://sx.test/other", `${node}//`, undefined])("never credits an override at %s", requestedBaseUrl => {
    record({ requestedBaseUrl });
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("unknown");
  });

  it("isolates observations for a changed configured node", () => {
    record();
    expect(searxngUpstreamHealth("https://sx.test/other", 1_000).status).toBe("unknown");
  });

  it("reports failure before fallback, mixed outcomes, and bounded counts", () => {
    record({ body: undefined });
    expect(searxngUpstreamHealth(node, 1_000)).toMatchObject({ status: "down", detail: expect.stringContaining("transport failure") });
    record();
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("degraded");
    for (let i = 0; i < 500; i++) record();
    expect(searxngUpstreamHealth(node, 1_000).detail).toBe("20 recent configured SearXNG request(s) succeeded");
  });

  it("keeps partial upstream failure degraded even when useful rows are served", () => {
    record({ body: JSON.stringify({ results: [{ url: "https://example.com/", title: "Banana" }], unresponsive_engines: [["other", "Suspended secret reason"]] }) });
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("degraded");
    expect(JSON.stringify(searxngUpstreamHealth(node, 1_000))).not.toContain("secret reason");
  });

  it("keeps honest empty and off-topic rows distinct from a refused empty body", () => {
    record({ body: '{"results":[]}' });
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("ok");
    __resetDataPathObservations();
    record({ body: '{"results":[],"unresponsive_engines":[["engine","private error"]]}' });
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("down");
    expect(JSON.stringify(searxngUpstreamHealth(node, 1_000))).not.toContain("private error");
    __resetDataPathObservations();
    record({ accepted: false });
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("ok");
    __resetDataPathObservations();
    record({ body: '{"results":[]}', accepted: false });
    expect(searxngUpstreamHealth(node, 1_000).status).toBe("down");
  });

  it.each([
    "not JSON", "null", "[]", "{}", '{"results":null}', '{"results":[null]}',
    '{"results":[{"url":"javascript:alert(1)","title":"x"}]}',
    '{"results":[{"url":"https://example.com/","title":""}]}',
    '{"results":[{"url":"https://example.com/","title":"x","content":23}]}',
    '{"results":[],"error":"credential-bearing upstream detail"}',
    '{"results":[],"unresponsive_engines":"Suspended"}',
  ])("rejects invalid payload shape without exporting its text (%s)", invalid => {
    expect(validSearxngResponse(invalid)).toBe(false);
    record({ body: invalid });
    expect(searxngUpstreamHealth(node, 1_000)).toMatchObject({ status: "down", detail: expect.stringContaining("invalid JSON response or result rows") });
    expect(JSON.stringify(searxngUpstreamHealth(node, 1_000))).not.toContain(invalid);
  });
});
