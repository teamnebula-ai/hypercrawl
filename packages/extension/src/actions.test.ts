/** The worker's side of the popup's Save and Scrape buttons. Chrome and fetch are faked. */
import { describe, expect, it, vi } from "vitest";
import { createActionHandler, lastResult, SHOW_MS, type Action } from "./actions.js";
import { createFlowLog } from "./flow-log.js";

const POPUP = { id: "ext" };
const SAVE = { type: "save.login", tabId: 7, tabUrl: "https://www.shop.example/cart", enrollPool: false };
const SCRAPE = { type: "scrape.page", tabId: 7, tabUrl: "https://example.test/list" };

function setup(reply: (url: string) => Response, opts: { scripting?: boolean; cookies?: unknown[] } = {}) {
  const local: Record<string, unknown> = { serverUrl: "https://hc.example.test", apiKey: "hc_key" };
  const session: Record<string, unknown> = {};
  const area = (state: Record<string, unknown>) => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, state[k]])),
    set: async (patch: Record<string, unknown>) => { Object.assign(state, patch); },
  });
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return url.endsWith("/v1/extension/events") ? Response.json({ recorded: 1 }) : reply(url);
  });
  const page = { url: "https://example.test/list", title: "List", kind: "cards", rows: [{ title: "Ada" }] };
  const api = {
    runtime: { id: "ext" },
    storage: { local: area(local), session: area(session) },
    cookies: { getAll: async () => opts.cookies ?? [{ name: "sid", value: "fixture-secret", domain: ".shop.example", path: "/" }] },
    ...(opts.scripting === false ? {} : { scripting: { executeScript: async () => [{ frameId: 0, result: page }] } }),
  };
  const log = createFlowLog({ storage: api.storage.local, version: "0.9.3", fetchFn });
  const events = () => sent.filter((s) => s.url.endsWith("/events")).flatMap((s) => s.body.events as Array<Record<string, unknown>>);
  return { handle: createActionHandler(api, { log, userAgent: "UA", fetchFn, formatTime: (iso) => `[${iso}]` }), session, sent, events };
}
const saved = () => Response.json({ saved: { domain: "shop.example", cookieCount: 1, droppedOversized: [] }, verify: { ok: true } });

describe("createActionHandler", () => {
  it("saves a login, keeps the result for the next popup and reports the attempt", async () => {
    const f = setup(saved);
    const reply = await f.handle(SAVE, POPUP);
    expect(reply).toEqual({ ok: true, message: "Synced and verified: 1 cookie for shop.example." });
    expect(f.session.action).toMatchObject({ domain: "shop.example", state: "ok", text: "Synced and verified: 1 cookie for shop.example." });
    await vi.waitFor(() => expect(f.events()).toHaveLength(1));
    expect(f.events()[0]).toEqual({ flow: "save_login", at: expect.any(Number), ms: expect.any(Number), site: "shop.example" });
    expect(JSON.stringify(f.sent.at(-1))).not.toContain("fixture-secret");
  });

  it("reports the server's refusal with its reason and keeps the message", async () => {
    const f = setup(() => Response.json({ error: "origin not allowed" }, { status: 403 }));
    const error = "Upload error: HyperCrawl answered 403: origin not allowed";
    expect(await f.handle(SAVE, POPUP)).toEqual({ ok: false, error });
    expect(f.session.action).toMatchObject({ state: "err", text: error });
    await vi.waitFor(() => expect(f.events()).toEqual([expect.objectContaining({ flow: "save_login", reason: "forbidden", site: "shop.example" })]));
  });

  it("sends LinkedIn through its own save", async () => {
    const f = setup(() => Response.json({ saved: {} }), { cookies: [{ name: "li_at", value: "v", domain: ".linkedin.com", path: "/" }] });
    expect(await f.handle({ ...SAVE, tabUrl: "https://www.linkedin.com/feed/" }, POPUP)).toMatchObject({ ok: true });
    expect(f.sent[0]!.body).toMatchObject({ domain: "linkedin.com", userAgent: "UA" });
    await vi.waitFor(() => expect(f.events()[0]).toMatchObject({ flow: "save_linkedin", site: "linkedin.com" }));
  });

  it("scrapes a page and never reports which one", async () => {
    const f = setup(() => Response.json({ datasetId: "ds-1", itemCount: 2, expiresAt: "2026-10-17T15:00:00.000Z" }));
    expect(await f.handle(SCRAPE, POPUP)).toEqual({ ok: true, message: "Saved 2 rows as dataset ds-1, deleted [2026-10-17T15:00:00.000Z]." });
    await vi.waitFor(() => expect(f.events()).toHaveLength(1));
    expect(JSON.stringify(f.events())).not.toContain("example.test");
  });

  it("ignores other messages and refuses senders other than this extension's popup", async () => {
    const f = setup(saved);
    expect(await f.handle({ type: "other" }, POPUP)).toBeUndefined();
    expect(await f.handle({ type: "toString" }, POPUP)).toBeUndefined();
    for (const sender of [{ id: "other-ext" }, { id: "ext", tab: { id: 3 } }]) {
      expect(await f.handle(SAVE, sender)).toEqual({ ok: false, error: "Saves and scrapes are started only from the Collector popup." });
    }
    expect(await f.handle({ ...SAVE, tabUrl: "chrome://extensions" }, POPUP)).toMatchObject({ ok: false });
    expect(f.sent).toEqual([]);
  });

  it("reports a missing scripting permission instead of throwing", async () => {
    const f = setup(saved, { scripting: false });
    expect(await f.handle(SCRAPE, POPUP)).toEqual({ ok: false, error: "Allow Chrome's scripting permission to scrape pages." });
    await vi.waitFor(() => expect(f.events()[0]).toMatchObject({ reason: "permission_declined" }));
  });
});

describe("lastResult", () => {
  const action: Action = { domain: "x.com", state: "ok", text: "Saved", at: 1_000 };
  it("shows the last result on the same site only, for a while", () => {
    expect(lastResult(action, "x.com", 2_000)).toEqual({ text: "Saved", kind: "ok", running: false });
    expect(lastResult(action, "reddit.com", 2_000)).toBeNull();
    expect(lastResult(action, "x.com", 1_000 + SHOW_MS)).toBeNull();
    expect(lastResult(undefined, "x.com")).toBeNull();
  });
  it("stops showing a save as running when its worker must have died", () => {
    expect(lastResult({ ...action, state: "running" }, "x.com", 2_000)).toMatchObject({ running: true });
    expect(lastResult({ ...action, state: "running" }, "x.com", 1_000 + SHOW_MS)).toBeNull();
  });
});
