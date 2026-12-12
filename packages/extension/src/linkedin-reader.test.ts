import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkedInReader, linkedInReadUrl } from "./linkedin-reader.js";

const URL = "https://www.linkedin.com/feed/";
const snapshot = () => ({ url: URL, title: "Feed | LinkedIn", html: "<main>Example</main>", text: "Example", authenticated: true, source: "chrome-profile" });
function fixture() {
  const tab = { id: 7, url: URL, status: "complete", incognito: false };
  const api = {
    storage: { local: { get: vi.fn(async () => ({ linkedinConnected: true })) } },
    permissions: { contains: vi.fn(async () => true) },
    tabs: {
      query: vi.fn(async () => [tab]),
      get: vi.fn(async () => ({ ...tab })),
      create: vi.fn(async () => ({ ...tab, id: 8 })),
      remove: vi.fn(async () => {}),
    },
    scripting: { executeScript: vi.fn(async () => [{ frameId: 0, result: snapshot() }]) },
  };
  return { api, reader: createLinkedInReader(api, { timeoutMs: 50, pollMs: 2 }) };
}
afterEach(() => vi.useRealTimers());

describe("LinkedIn current-profile URL boundary", () => {
  it.each(["/feed", "/in/example-user/", "/company/example/", "/school/example/", "/mynetwork", "/mynetwork/grow/", "/jobs/view/4500535107/", "/jobs/search/", "/jobs/collections/recommended/"])("allows a canonical read page %s", path => {
    expect(linkedInReadUrl(`https://linkedin.com${path}`)).toBe(`https://www.linkedin.com${path.replace(/\/?$/, "/")}`);
  });
  it.each([
    "https://www.linkedin.com/login", "https://www.linkedin.com/logout", "https://www.linkedin.com/messaging/",
    "https://www.linkedin.com/psettings/", "https://www.linkedin.com/feed/?token=abc", "https://www.linkedin.com/feed/#action",
    "https://www.linkedin.com/in/me/edit/", "https://www.linkedin.com/company/example/admin/", "https://www.linkedin.com/feed/%2e%2e/logout",
    "https://www.linkedin.com/jobs/", "https://www.linkedin.com/jobs/view/not-an-id/", "https://www.linkedin.com/jobs/view/4500535107/apply/",
    "https://evil.linkedin.com/feed/", "https://www.linkedin.com.evil.test/feed/", "http://www.linkedin.com/feed/",
    "https://name:secret@www.linkedin.com/feed/", "https://www.linkedin.com:444/feed/", "javascript:alert(1)",
  ])("denies %s", url => expect(() => linkedInReadUrl(url)).toThrow());
});

const URN = "ACoAAAExampleMemberUrn0001";
const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));
const SEARCH = `https://www.linkedin.com/search/results/people/?connectionOf=${enc([URN])}&network=${enc(["F", "S"])}`;

describe("LinkedIn connections search boundary", () => {
  it("canonicalises one member's connections list", () => {
    expect(linkedInReadUrl(`https://www.linkedin.com/search/results/people/?origin=MEMBER_PROFILE_CANNED_SEARCH&network=${enc(["F", "S"])}&connectionOf=${enc([URN])}`)).toBe(SEARCH);
    expect(linkedInReadUrl(`${SEARCH}&page=2`)).toBe(`${SEARCH}&page=2`);
  });
  it.each([
    `https://www.linkedin.com/search/results/people/?keywords=ceo`,
    `${SEARCH}&keywords=ceo`, `${SEARCH}&sid=abc`, `${SEARCH}&page=101`,
    `https://www.linkedin.com/search/results/people/?connectionOf=${enc([URN, URN])}`,
    `https://www.linkedin.com/search/results/all/?connectionOf=${enc([URN])}`,
  ])("denies %s", url => expect(() => linkedInReadUrl(url)).toThrow());
  it("lets an open tab carry LinkedIn's own extra parameters but not a different member", () => {
    expect(linkedInReadUrl(`${SEARCH}&sid=xyz`, { lenient: true })).toBe(SEARCH);
    expect(linkedInReadUrl(`https://www.linkedin.com/search/results/people/?connectionOf=${enc(["ACoAAAOtherMember00002"])}&sid=x`, { lenient: true })).not.toBe(SEARCH);
  });
  it("reads a connections page whose tab URL gained a tracking parameter", async () => {
    const { api } = fixture();
    const tab = { id: 7, url: `${SEARCH}&sid=abc`, status: "complete", incognito: false };
    api.tabs.query.mockResolvedValue([tab]);
    api.tabs.get.mockResolvedValue({ ...tab });
    api.scripting.executeScript.mockResolvedValue([{ frameId: 0, result: { ...snapshot(), url: tab.url } }]);
    const reader = createLinkedInReader(api, { timeoutMs: 50, pollMs: 2 });
    expect((await reader.read(SEARCH)).url).toBe(SEARCH);
    expect(api.tabs.create).not.toHaveBeenCalled();
  });
});

describe("LinkedIn current-profile reads", () => {
  it("reads an existing matching tab without navigating or closing it", async () => {
    const { api, reader } = fixture();
    expect(await reader.read(URL)).toEqual(snapshot());
    expect(api.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 7 }, world: "ISOLATED" }));
    expect(api.tabs.create).not.toHaveBeenCalled();
    expect(api.tabs.remove).not.toHaveBeenCalled();
  });
  it("opens an inactive owned tab when needed and closes only that tab", async () => {
    const { api, reader } = fixture();
    api.tabs.query.mockResolvedValue([]);
    await reader.read(URL);
    expect(api.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: URL, active: false });
    expect(api.tabs.remove).toHaveBeenCalledExactlyOnceWith(8);
  });
  it.each(["consent", "permission"])("requires explicit %s before reading", async gate => {
    const { api, reader } = fixture();
    if (gate === "consent") api.storage.local.get.mockResolvedValue({ linkedinConnected: false });
    else api.permissions.contains.mockResolvedValue(false);
    await expect(reader.read(URL)).rejects.toThrow(/Connect LinkedIn/);
    expect(api.tabs.query).not.toHaveBeenCalled();
    expect(api.scripting.executeScript).not.toHaveBeenCalled();
  });
  it("fails closed if consent is revoked during the snapshot", async () => {
    const { api, reader } = fixture();
    api.scripting.executeScript.mockImplementation(async () => {
      api.storage.local.get.mockResolvedValue({ linkedinConnected: false });
      return [{ frameId: 0, result: snapshot() }];
    });
    await expect(reader.read(URL)).rejects.toThrow(/Connect LinkedIn/);
  });
  it("does not inject into a redirected login page and closes its owned tab", async () => {
    const { api, reader } = fixture();
    api.tabs.query.mockResolvedValue([]);
    api.tabs.get.mockResolvedValue({ id: 8, url: "https://www.linkedin.com/login", status: "complete", incognito: false });
    await expect(reader.read(URL)).rejects.toThrow();
    expect(api.scripting.executeScript).not.toHaveBeenCalled();
    expect(api.tabs.remove).toHaveBeenCalledExactlyOnceWith(8);
  });
  it("rejects an auth wall without another navigation", async () => {
    const { api, reader } = fixture();
    api.scripting.executeScript.mockResolvedValue([{ frameId: 0, result: { url: URL, authenticated: false, authRequired: true } as unknown as ReturnType<typeof snapshot> }]);
    await expect(reader.read(URL)).rejects.toThrow(/needs sign-in/);
    expect(api.tabs.create).not.toHaveBeenCalled();
  });
  it("rejects a tab that navigates while snapshotting", async () => {
    const { api, reader } = fixture();
    api.scripting.executeScript.mockImplementation(async () => {
      api.tabs.get.mockResolvedValue({ id: 7, url: "https://www.linkedin.com/in/someone/", status: "complete", incognito: false });
      return [{ frameId: 0, result: snapshot() }];
    });
    await expect(reader.read(URL)).rejects.toThrow(/navigated/);
    expect(api.tabs.remove).not.toHaveBeenCalled();
  });
  it.each(["oversized", "wrong frame", "wrong URL", "wrong source"])("rejects a %s snapshot", async mode => {
    const { api, reader } = fixture();
    const result = snapshot();
    if (mode === "oversized") result.html = "x".repeat(1024 * 1024);
    if (mode === "wrong URL") result.url = "https://www.linkedin.com/in/someone/";
    if (mode === "wrong source") result.source = "remote-browser";
    api.scripting.executeScript.mockResolvedValue([{ frameId: mode === "wrong frame" ? 9 : 0, result }]);
    await expect(reader.read(URL)).rejects.toThrow();
  });
  it("does not return data after bridge disconnection", async () => {
    const { api, reader } = fixture();
    let connected = true;
    api.scripting.executeScript.mockImplementation(async () => {
      connected = false;
      return [{ frameId: 0, result: snapshot() }];
    });
    await expect(reader.read(URL, { isConnected: () => connected })).rejects.toThrow(/disconnected/);
  });
  it("serializes requests and closes only an owned tab when canceled", async () => {
    const { api, reader } = fixture();
    api.tabs.query.mockResolvedValue([]);
    let finish!: (value: { frameId: number; result: ReturnType<typeof snapshot> }[]) => void;
    api.scripting.executeScript.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const first = reader.read(URL);
    const rejected = expect(first).rejects.toThrow(/disconnected/);
    await vi.waitFor(() => expect(api.scripting.executeScript).toHaveBeenCalled(), { interval: 1 });
    await expect(reader.read(URL)).rejects.toThrow(/already in progress/);
    reader.cancel();
    await rejected;
    expect(api.tabs.remove).toHaveBeenCalledExactlyOnceWith(8);
    finish([{ frameId: 0, result: snapshot() }]);
  });
  it("times out and cleans up even if Chrome creates the tab after the deadline", async () => {
    vi.useFakeTimers();
    const { api, reader } = fixture();
    api.tabs.query.mockResolvedValue([]);
    let create!: (value: { id: number; url: string; status: string; incognito: boolean }) => void;
    api.tabs.create.mockImplementation(() => new Promise(resolve => { create = resolve; }));
    const result = expect(reader.read(URL)).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(51);
    await result;
    create({ id: 99, url: URL, status: "complete", incognito: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.tabs.remove).toHaveBeenCalledExactlyOnceWith(99);
    expect(api.scripting.executeScript).not.toHaveBeenCalled();
  });
});
