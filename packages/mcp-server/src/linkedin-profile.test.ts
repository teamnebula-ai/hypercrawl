import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildAcquireRunner, createServer, type ServerDeps } from "./index.js";
import { buildAccountCaptures } from "./account-capture.js";
import { buildBrowserCapture, buildBrowserCaptureAll, buildBrowserRenderHtml } from "./browser-capture.js";
import { probeAccount } from "./account-probe.js";
import { GuidedLoginStore } from "./guided-login.js";

const url = "https://www.linkedin.com/feed/";
const page = { url, title: "Feed", html: "<main>Profile fixture</main>", text: "Profile fixture", authenticated: true as const, source: "chrome-profile" as const };
const clients: Client[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.close())); });
async function client(overrides: Partial<ServerDeps> = {}) {
  const deps = { registry: {}, tenantId: "owner", version: "test", fetchHtml: vi.fn(), ...overrides } as ServerDeps;
  const server = createServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "test" });
  await Promise.all([server.connect(b), c.connect(a)]);
  clients.push(c);
  return c;
}
const text = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0]!.text;

describe("LinkedIn profile routing", () => {
  it("reads the original profile via its explicit MCP tool, omitting raw HTML", async () => {
    const read = vi.fn(async () => page);
    const c = await client({ collectorRead: read });
    const res = await c.callTool({ name: "hypercrawl_linkedin_read", arguments: {} });
    expect(res.isError).not.toBe(true);
    expect(JSON.parse(text(res))).toEqual({ url, title: "Feed", text: "Profile fixture", authenticated: true, source: "chrome-profile" });
    expect(read).toHaveBeenCalledWith(url);
  });
  it("returns people with profile URLs for one member's connections list", async () => {
    const search = `https://www.linkedin.com/search/results/people/?connectionOf=${encodeURIComponent(JSON.stringify(["ACoAAAExampleMemberUrn0001"]))}`;
    const html = `<main><div role="list"><div role="listitem"><a href="https://www.linkedin.com/in/jane-doe/"><p><a href="https://www.linkedin.com/in/jane-doe/">Jane Doe</a><span> • 2nd</span></p><p>Founder</p><p>Portland</p></a></div></div></main>`;
    const read = vi.fn(async () => ({ ...page, url: search, title: "Search | LinkedIn", html }));
    const c = await client({ collectorRead: read });
    const res = await c.callTool({ name: "hypercrawl_linkedin_read", arguments: { url: search } });
    expect(JSON.parse(text(res)).people).toEqual([
      { name: "Jane Doe", headline: "Founder", location: "Portland", degree: "2nd", profileUrl: "https://www.linkedin.com/in/jane-doe/" },
    ]);
    expect(JSON.parse(text(res))).not.toHaveProperty("html");
  });
  it("returns the profile's own connections link as connectionsUrl", async () => {
    const profile = "https://www.linkedin.com/in/example-member/";
    const list = `https://www.linkedin.com/search/results/people/?connectionOf=${encodeURIComponent(JSON.stringify(["ACoAAAExampleMemberUrn0001"]))}`;
    const html = `<main><a href="${list}&network=${encodeURIComponent('["F"]')}">Alex and 3 other mutual connections</a><a href="${list}">500+ connections</a></main>`;
    const c = await client({ collectorRead: vi.fn(async () => ({ ...page, url: profile, html })) });
    const res = await c.callTool({ name: "hypercrawl_linkedin_read", arguments: { url: profile } });
    expect(JSON.parse(text(res)).connectionsUrl).toBe(list);
  });
  it("returns a job detail for a job page", async () => {
    const job = "https://www.linkedin.com/jobs/view/4500535107/";
    const html = `<main><h1>Staff Engineer</h1><a href="https://www.linkedin.com/company/acme/">Acme</a>
      <div>Austin, Texas, United States · Hybrid</div><div>Full-time</div>
      <div>$180,000 - $220,000 a year</div><div>Posted 2 days ago</div><span>Easy Apply</span>
      <h2>About the job</h2><p>Build the platform.</p></main>`;
    const read = vi.fn(async () => ({ ...page, url: job, title: "Staff Engineer | LinkedIn", html, text: "Staff Engineer" }));
    const c = await client({ collectorRead: read });
    const res = await c.callTool({ name: "hypercrawl_linkedin_read", arguments: { url: job } });
    expect(res.isError).not.toBe(true);
    expect(JSON.parse(text(res)).job).toMatchObject({
      title: "Staff Engineer", company: "Acme", workplaceType: "Hybrid", employmentType: "Full-time", easyApply: true, applyUrl: "",
    });
    expect(JSON.parse(text(res))).not.toHaveProperty("html");
  });

  it("returns a loud MCP failure for a disconnected Collector", async () => {
    const c = await client({ collectorRead: async () => { throw new Error("Collector is unavailable"); } });
    const res = await c.callTool({ name: "hypercrawl_linkedin_read", arguments: { url } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Collector is unavailable");
  });
  it("acquire bypasses registry replay and all browser rungs", async () => {
    const remote = vi.fn();
    const run = buildAcquireRunner({ registry: { findApiTemplate: remote }, tenantId: "owner", version: "test", collectorRead: async () => page,
      fetchHtml: remote, runAgent: remote, runVisionLoop: remote, runSom: remote } as unknown as ServerDeps);
    const result = await run(url);
    expect(result.blocked).toBe(false);
    expect(result.data).toMatchObject({ authenticated: true, source: "chrome-profile" });
    expect(remote).not.toHaveBeenCalled();
  });
  it("data learn cannot open a recording browser or replay cached LinkedIn API requests", async () => {
    const learnApi = vi.fn();
    const c = await client({ collectorRead: async () => page, learnApi });
    const result = await c.callTool({ name: "hypercrawl_data", arguments: { url, learn: true } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(text(result)).page.source).toBe("chrome-profile");
    expect(learnApi).not.toHaveBeenCalled();
  });
  it("generic agent rejects LinkedIn before invoking even injected launchers", async () => {
    const runAgent = vi.fn(); const runVisionLoop = vi.fn();
    const c = await client({ runAgent, runVisionLoop });
    for (const driver of ["dom", "vision"]) {
      const result = await c.callTool({ name: "hypercrawl_agent", arguments: { url, goal: "read", driver } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("current Chrome profile");
    }
    expect(runAgent).not.toHaveBeenCalled(); expect(runVisionLoop).not.toHaveBeenCalled();
  });
  it("MCP guided login hands LinkedIn to the store in the caller's tenant, and reports a refusal loudly", async () => {
    const start = vi.fn(async () => ({ loginId: "l", platform: "linkedin", label: "fixture", state: "waiting", expiresAt: "t", liveUrl: "https://hc/live/l" }));
    const ok = await client({ guidedLogin: { start } as unknown as GuidedLoginStore });
    const res = await ok.callTool({ name: "hypercrawl_auth_login_start", arguments: { platform: "linkedin", label: "fixture" } });
    expect(res.isError).not.toBe(true);
    expect(start).toHaveBeenCalledWith({ platform: "linkedin", label: "fixture", tenantId: "owner" });
    const off = await client({ guidedLogin: new GuidedLoginStore({ open: vi.fn(), resolveProxy: vi.fn(), save: vi.fn() }) });
    const refused = await off.callTool({ name: "hypercrawl_auth_login_start", arguments: { platform: "linkedin", label: "fixture" } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/HYPERCRAWL_LINKEDIN_PROFILE_DIR/);
  });
  it("account capture never selects the LinkedIn pool or falls back to anonymous capture", async () => {
    const forbidden = vi.fn(async () => { throw new Error("must not run"); });
    const capture = buildAccountCaptures({ env: {}, tenantId: "owner", store: { listAccounts: forbidden } as never },
      { capture: forbidden, captureAll: forbidden, renderHtml: forbidden });
    expect(await capture.browserCapture(url, "voyager")).toBeNull();
    expect(await capture.browserCaptureAll(url, "voyager")).toEqual([]);
    await expect(capture.browserRenderHtml(url)).rejects.toThrow(/current Chrome profile/);
    expect(forbidden).not.toHaveBeenCalled();
    expect(await probeAccount({}, "linkedin", { cookies: [], origins: [] })).toBe(false);
  });
  it("anonymous platform capture cannot open a fresh LinkedIn browser", async () => {
    const env = { HYPERCRAWL_NATIVE_PROXY: "http://fixture.test:8080" };
    expect(await buildBrowserCapture(env)!(url, "voyager")).toBeNull();
    expect(await buildBrowserCaptureAll(env)!(url, "voyager")).toEqual([]);
    await expect(buildBrowserRenderHtml(env)!(url)).rejects.toThrow(/current Chrome profile/);
  });
  it("guided-login store rejects LinkedIn before allocating a browser", async () => {
    const open = vi.fn(); const resolveProxy = vi.fn();
    const store = new GuidedLoginStore({ open, resolveProxy, save: vi.fn() });
    await expect(store.start({ platform: "linkedin", label: "fixture", tenantId: "owner" })).rejects.toThrow(/current Chrome profile/);
    expect(open).not.toHaveBeenCalled(); expect(resolveProxy).not.toHaveBeenCalled();
  });
});
