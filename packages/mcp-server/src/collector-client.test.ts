import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCollectorReader, buildLinkedInSearcher, CollectorUnavailableError, linkedInSiteQuery } from "./collector-client.js";
import { buildServerDeps } from "./deps.js";
import { runWithTenant } from "./tenant-context.js";

const url = "https://www.linkedin.com/feed/";
const page = { url, title: "Feed", html: "<main>Signed-in content</main>", text: "Signed-in content", authenticated: true, source: "chrome-profile" };
const env = { HYPERCRAWL_COLLECTOR_URL: "http://127.0.0.1:9868", HYPERCRAWL_COLLECTOR_TOKEN: "fixture-token", HYPERCRAWL_COLLECTOR_TENANT: "owner" };
const response = (body: unknown = page) => new Response(JSON.stringify(body), { status: 200 });
afterEach(() => vi.unstubAllGlobals());

describe("Collector original-profile client", () => {
  it("sends only the requested page and never follows redirects", async () => {
    const fetcher = vi.fn(async () => response());
    await expect(buildCollectorReader(env, () => "owner", fetcher)(url)).resolves.toEqual(page);
    const [target, options] = fetcher.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(String(target)).toBe("http://127.0.0.1:9868/page");
    expect(options.redirect).toBe("error");
    expect(JSON.parse(options.body as string)).toEqual({ url });
    expect(options.headers).toMatchObject({ authorization: "Bearer fixture-token" });
  });
  it("fails closed when unconfigured or accessed by another tenant, without network I/O", async () => {
    const fetcher = vi.fn();
    await expect(buildCollectorReader({}, () => "owner", fetcher)(url)).rejects.toThrow(/not connected/);
    await expect(buildCollectorReader(env, () => "other", fetcher)(url)).rejects.toThrow(/this tenant/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["https://127.0.0.1", "http://localhost:9868", "http://127.0.0.1.attacker.test", "http://10.0.0.1", "http://token@127.0.0.1", "http://127.0.0.1/path"])("rejects unsafe endpoint %s", async (endpoint) => {
    const fetcher = vi.fn();
    await expect(buildCollectorReader({ ...env, HYPERCRAWL_COLLECTOR_URL: endpoint }, () => "owner", fetcher)(url)).rejects.toThrow(/loopback/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["https://attacker.test", "https://www.linkedin.com/logout", "https://www.linkedin.com/feed/?redirect=logout", "https://www.linkedin.com/jobs/", "https://www.linkedin.com/messaging/", "https://www.linkedin.com/jobs/view/4500535107/apply/"])("rejects unsafe page URL %s", async (input) => {
    const fetcher = vi.fn();
    await expect(buildCollectorReader(env, () => "owner", fetcher)(input)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { ...page, authenticated: false }, { ...page, source: "remote" },
    { ...page, url: "https://www.linkedin.com/login" }, { ...page, url: "https://www.linkedin.com/in/other/" },
    { ...page, text: "" },
  ])("rejects unauthenticated, redirected, or empty results", async (result) => {
    await expect(buildCollectorReader(env, () => "owner", async () => response(result))(url)).rejects.toThrow();
  });
  it("bounds the response body", async () => {
    await expect(buildCollectorReader(env, () => "owner", async () => response({ ...page, html: "x".repeat(2 * 1024 * 1024) }))(url))
      .rejects.toThrow(/response limit/);
  });
  it("does not expose bridge error payloads", async () => {
    await expect(buildCollectorReader(env, () => "owner", async () => new Response("private fixture", { status: 403 }))(url))
      .rejects.toThrow(/^Collector page read failed \(403\)/);
  });
  it("routes a job view through the Collector before any direct fetch", async () => {
    const job = "https://www.linkedin.com/jobs/view/4500535107/";
    const jobPage = { ...page, url: job, title: "Role | LinkedIn", text: "Role at Acme" };
    const fetcher = vi.fn(async () => response(jobPage));
    vi.stubGlobal("fetch", fetcher);
    const fallback = vi.fn(async () => "fallback");
    const deps = buildServerDeps(env, { version: "test", tenantId: "owner", fetchHtml: fallback, renderHtml: fallback });
    expect(await deps.fetchPage!(job)).toEqual({ html: jobPage.html, blocked: false, via: "chrome-profile" });
    expect(fallback).not.toHaveBeenCalled();
    const [, options] = fetcher.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(JSON.parse(options.body as string)).toEqual({ url: job });
  });

  it("routes repeated LinkedIn reads before all fetch overrides and isolates request tenants", async () => {
    const fetcher = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetcher);
    const fallback = vi.fn(async () => "fallback");
    const deps = buildServerDeps(env, { version: "test", tenantId: "owner", fetchHtml: fallback });
    expect(await deps.fetchHtml(url)).toBe(page.html);
    expect(await deps.fetchPage!(url)).toEqual({ html: page.html, blocked: false, via: "chrome-profile" });
    expect(await deps.browserRenderHtml!(url)).toBe(page.html);
    await expect(runWithTenant("other", () => deps.fetchHtml(url))).rejects.toThrow(/this tenant/);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fallback).not.toHaveBeenCalled();
  });
  it("does not escalate to a browser when the Collector disconnects", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("disconnected"); }));
    const fallback = vi.fn();
    const deps = buildServerDeps(env, { version: "test", tenantId: "owner", fetchHtml: fallback, renderHtml: fallback });
    await expect(deps.fetchHtml(url)).rejects.toThrow(/Collector is unavailable/);
    expect(fallback).not.toHaveBeenCalled();
  });
});

describe("the Mac's own LinkedIn browser", () => {
  const profile = "https://www.linkedin.com/in/example/";
  const local = { ...page, url: profile, source: "local-browser" };
  const found = { url: "https://www.linkedin.com/search/results/people/?keywords=x", results: [{ title: "Jane", url: profile }] };

  it("accepts a page from it and keeps its source", async () => {
    await expect(buildCollectorReader(env, () => "owner", async () => response(local))(profile)).resolves.toEqual(local);
  });
  it("reports a missing page as missing, not as an unavailable Collector that a proxied route should retry", async () => {
    const read = buildCollectorReader(env, () => "owner", async () => new Response("{}", { status: 404 }))(profile);
    await expect(read).rejects.toThrow(/no page at this address/);
    await expect(read).rejects.not.toBeInstanceOf(CollectorUnavailableError);
  });
  it("searches for the owning tenant only, and refuses an unexpected answer", async () => {
    const fetcher = vi.fn(async () => response(found));
    await expect(buildLinkedInSearcher(env, () => "owner", fetcher)("people", "Jane Doe", 1000)).resolves.toEqual(found);
    const [target, options] = fetcher.mock.calls[0]! as unknown as [URL, RequestInit];
    expect([String(target), JSON.parse(options.body as string)]).toEqual(["http://127.0.0.1:9868/linkedin-search", { kind: "people", keywords: "Jane Doe" }]);
    await expect(buildLinkedInSearcher(env, () => "other", fetcher)("people", "x", 1000)).rejects.toThrow(/this tenant/);
    await expect(buildLinkedInSearcher({}, () => "owner", fetcher)("people", "x", 1000)).rejects.toThrow(/not connected/);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(buildLinkedInSearcher(env, () => "owner", async () => response({ results: "no" }))("people", "x", 1000)).rejects.toThrow();
  });
  it("takes over only a plain profile or company query", () => {
    expect(linkedInSiteQuery("site:linkedin.com/in Jane Doe Acme")).toEqual({ kind: "people", keywords: "Jane Doe Acme" });
    expect(linkedInSiteQuery('"Acme Corp" site:https://www.linkedin.com/company/')).toEqual({ kind: "companies", keywords: '"Acme Corp"' });
    for (const q of ["Jane Doe linkedin", "site:linkedin.com/in", "site:linkedin.com Jane", "site:linkedin.com/jobs welder", "site:linkedin.com/in Jane -recruiter", "site:linkedin.com/in Jane OR Joan", "site:linkedin.com/in intitle:CTO Acme", "site:linkedin.com/in site:x.com Jane"]) {
      expect(linkedInSiteQuery(q), q).toBeUndefined();
    }
  });
});
