/**
 * hypercrawl_find action=platform (Phase 8 C1): when the platform cannot answer (an
 * upstream 403, an unknown provider, an unsupported capability), hypercrawl_platform
 * explains why in plain text with no isError. Through the find verb that text must
 * surface as a typed error (code PLATFORM_UNAVAILABLE), never as a non-error result
 * that a caller's `find.records` silently fails to resolve against.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { VERB_FACADES } from "./verbs.js";

const store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 });
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

function deps(): ServerDeps {
  return {
    version: "test", tenantId: "t", fetchHtml: async () => "<html><body><h1>Hi</h1></body></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store,
  } as ServerDeps;
}

async function connect() {
  const server = createServer({ ...deps(), toolsets: "verbs" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "find-platform-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");
const find = VERB_FACADES.find((f) => f.name === "hypercrawl_find")!;
const plain = (text: string) => async () => ({ content: [{ type: "text", text }] });

describe("hypercrawl_find action=platform: a platform that cannot answer is a typed error", () => {
  it("an upstream refusal wrapped as text becomes isError with code PLATFORM_UNAVAILABLE", async () => {
    const text = 'hypercrawl_platform: "reddit" could not fetch this request: reddit answered HTTP 403 for /search.json.';
    const r = await find.invoke!({ action: "platform", platform: "reddit", query: "tents" }, plain(text)) as { isError?: boolean };
    expect(r.isError).toBe(true);
    const body = JSON.parse(textOf(r)) as { code: string; retryable: boolean; error: string; platform: string; status?: number };
    expect(body.code).toBe("PLATFORM_UNAVAILABLE");
    expect(body.retryable).toBe(false);
    expect(body.platform).toBe("reddit");
    expect(body.status).toBe(403);
    expect(body.error).toContain("HTTP 403");
  });

  it("records pass through unchanged, and other find actions are not touched", async () => {
    const ok = JSON.stringify({ kind: "search", records: [{ url: "https://www.reddit.com/r/x/comments/1/a/" }] });
    expect(await find.invoke!({ action: "platform", platform: "reddit", query: "q" }, plain(ok))).toEqual({ content: [{ type: "text", text: ok }] });
    const mapText = "not json, but map's own business";
    expect(await find.invoke!({ action: "map", url: "https://e.test/" }, plain(mapText))).toEqual({ content: [{ type: "text", text: mapText }] });
  });

  it("an error result from the platform tool stays an error", async () => {
    const err = { isError: true, content: [{ type: "text", text: "LinkedIn structured API capture is disabled." }] };
    expect(await find.invoke!({ action: "platform", platform: "linkedin", query: "q" }, async () => err)).toEqual(err);
  });

  it("end to end: an unknown provider through the find verb is a typed error, not plain text", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "hypercrawl_find", arguments: { action: "platform", platform: "no_such_platform", query: "x" } });
    expect(r.isError).toBe(true);
    const body = JSON.parse(textOf(r)) as { code: string; error: string };
    expect(body.code).toBe("PLATFORM_UNAVAILABLE");
    expect(body.error).toContain("no_such_platform");
  });
});
