import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkedInLocalEngine, linkedInLocalTarget, type LinkedInToolClient } from "./linkedin-local.js";
import { linkedInPageFields } from "./linkedin-people.js";

const PROFILE = "https://www.linkedin.com/in/jane-doe/";
const URN = "ACoAAB1234567890abcdefghijklmnop";
const profile = {
  url: PROFILE, sections: { main_profile: "Jane Doe\n\nCTO at <Acme>\n\n500+ connections" }, profile_urn: URN,
  references: { main_profile: [{ kind: "company", url: "/company/acme/", text: "Acme" }, { kind: "external", url: "javascript:alert(1)", text: "bad" }] },
};
const people = {
  url: "https://www.linkedin.com/search/results/people/?keywords=Jane+Doe",
  sections: { search_results: "Jane Doe \n • 2nd\n\nCTO at Acme\n\nDenver, Colorado\n\nMessage\n\nCurrent: CTO at Acme\n\nJohn Doe \n • 3rd+\n\nPilot\n\nReno" },
  references: { search_results: [{ kind: "person", url: "/in/jane-doe/", text: "Jane Doe" }, { kind: "company", url: "/company/acme/", text: "Acme" }, { kind: "person", url: "/in/john-doe/", text: "John Doe" }, { kind: "person", url: "/in/jane-doe/", text: "Jane Doe" }] },
};
const ok = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const failed = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); vi.useRealTimers(); });

function fixture(answer: (name: string, args: Record<string, unknown>) => unknown = () => ok(profile), opts: { dailyLimit?: number; now?: () => number; idleMs?: number; callTimeoutMs?: number } = {}) {
  const client = { callTool: vi.fn(async (p: { name: string; arguments: Record<string, unknown> }) => answer(p.name, p.arguments)), close: vi.fn(async () => {}) } as unknown as LinkedInToolClient & { callTool: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  const connect = vi.fn(async () => client);
  const { dailyLimit = 80, ...rest } = opts;
  const engine = createLinkedInLocalEngine({ command: "/fixture/uvx", dailyLimit }, { connect, ...rest });
  stops.push(() => engine.stop());
  return { client, connect, engine };
}

describe("local LinkedIn engine", () => {
  it("maps only named profiles and companies to read-only tools", () => {
    expect(linkedInLocalTarget(PROFILE)).toEqual({ name: "get_person_profile", arguments: { linkedin_username: "jane-doe" } });
    expect(linkedInLocalTarget("https://www.linkedin.com/company/acme/")).toEqual({ name: "get_company_profile", arguments: { company_name: "acme" } });
    for (const url of ["https://www.linkedin.com/feed/", "https://www.linkedin.com/company/acme/admin/", "https://www.linkedin.com/jobs/view/123/", `https://www.linkedin.com/in/${URN}/`, "https://www.linkedin.com/messaging/", "https://evil.test/in/jane/"]) {
      expect(linkedInLocalTarget(url), url).toBeUndefined();
    }
  });

  it("returns the Collector page shape with escaped html, safe links and the connections list", async () => {
    const { engine, connect } = fixture();
    expect(connect).not.toHaveBeenCalled();
    const page = await engine.readPage(PROFILE);
    expect(page).toMatchObject({ url: PROFILE, title: "Jane Doe | LinkedIn", text: profile.sections.main_profile, authenticated: true, source: "local-browser" });
    expect(page.html).toContain("CTO at &lt;Acme&gt;");
    expect(page.html).toContain('href="https://www.linkedin.com/company/acme/"');
    expect(page.html).not.toContain("javascript:");
    expect(linkedInPageFields(page)).toEqual({ connectionsUrl: `https://www.linkedin.com/search/results/people/?connectionOf=${encodeURIComponent(JSON.stringify([URN]))}` });
  });

  it("leaves connectionsUrl out when it cannot know it, instead of reporting a hidden list", async () => {
    const { engine } = fixture(() => ok({ ...profile, profile_urn: undefined }));
    expect(linkedInPageFields(await engine.readPage(PROFILE))).toEqual({});
    expect(linkedInPageFields({ url: PROFILE, html: "<main></main>", source: "chrome-profile" })).toEqual({ connectionsUrl: null });
  });

  it("refuses a page that is not the one asked for, and an empty one", async () => {
    await expect(fixture(() => ok({ ...profile, url: "https://www.linkedin.com/in/other/" })).engine.readPage(PROFILE)).rejects.toThrow("linkedin_local_failed");
    await expect(fixture(() => ok({ url: PROFILE, sections: {} })).engine.readPage(PROFILE)).rejects.toThrow("linkedin_local_failed");
  });

  it.each(["This page doesn’t exist\n\nPlease check your URL", "This LinkedIn Page isn’t available\n\nThe page you’re searching for no longer exists."])("reports LinkedIn's missing-page screen as not found: %s", async (screen) => {
    const menu = "0 notifications\nSkip to search\nSkip to main content\nHome\nNetwork\n";
    await expect(fixture(() => ok({ url: PROFILE, sections: { main_profile: menu + screen } })).engine.readPage(PROFILE)).rejects.toThrow("linkedin_not_found");
    await expect(fixture(() => ok({ url: PROFILE, sections: { main_profile: menu } })).engine.readPage(PROFILE)).rejects.toThrow("linkedin_local_failed");
    await expect(fixture(() => ok({ url: PROFILE, sections: { main_profile: `Jane Doe\n${screen}` } })).engine.readPage(PROFILE)).resolves.toMatchObject({ title: "Jane Doe | LinkedIn" });
  });

  it("turns search references into deduplicated results of the asked kind with a short snippet", async () => {
    const { engine, client } = fixture(() => ok(people));
    const found = await engine.search("people", "Jane Doe");
    expect(client.callTool.mock.calls[0]![0]).toEqual({ name: "search_people", arguments: { keywords: "Jane Doe" } });
    expect(found.results).toEqual([
      { title: "Jane Doe", url: PROFILE, snippet: "CTO at Acme · Denver, Colorado · Current: CTO at Acme" },
      { title: "John Doe", url: "https://www.linkedin.com/in/john-doe/", snippet: "Pilot · Reno" },
    ]);
  });

  it("does not pass off a replaced search as an answer", async () => {
    const { engine } = fixture(() => ok({ ...people, section_errors: { search_results: { error_type: "search_replaced" } } }));
    await expect(engine.search("people", "Jane Doe")).rejects.toThrow("linkedin_local_failed");
  });

  it("runs one call at a time on one client, and skips a caller that left while queued", async () => {
    let running = 0, most = 0, gone = false;
    const { engine, connect, client } = fixture(() => ok(profile));
    client.callTool.mockImplementation(async () => { running += 1; most = Math.max(most, running); await new Promise(r => setTimeout(r, 10)); running -= 1; return ok(profile); });
    const left = [engine.readPage(PROFILE), engine.readPage(PROFILE)];
    const skipped = engine.readPage(PROFILE, () => gone);
    gone = true;
    await expect(skipped).rejects.toThrow("linkedin_local_unavailable");
    await Promise.all(left);
    expect([most, connect.mock.calls.length, client.callTool.mock.calls.length]).toEqual([1, 1, 2]);
  });

  it.each([
    ["Session expired. A login browser window has been opened. Sign in with your LinkedIn credentials there, then retry this tool.", "linkedin_local_sign_in_required"],
    ["Rate limit detected. Wait 300 seconds before trying again.", "linkedin_local_rate_limited"],
  ])("backs off after %s", async (text, code) => {
    let clock = 1_000_000;
    let answer: unknown = failed(text);
    const { engine, client } = fixture(() => answer, { now: () => clock });
    await expect(engine.readPage(PROFILE)).rejects.toThrow(code);
    answer = ok(profile);
    await expect(engine.readPage(PROFILE)).rejects.toThrow(code);
    expect(client.callTool).toHaveBeenCalledTimes(1);
    clock += 15 * 60_000;
    await expect(engine.readPage(PROFILE)).resolves.toMatchObject({ source: "local-browser" });
  });

  it.each([
    ["Another LinkedIn MCP client is currently using the browser. This is not a failure and your saved session was not changed. Wait a moment and call this exact tool again.", "linkedin_local_busy"],
    ["Scraping failed. LinkedIn page structure may have changed.\n\nFile an issue. Did you run --login? Authentication log attached.", "linkedin_local_failed"],
  ])("does not back off after %s", async (text, code) => {
    let answer: unknown = failed(text);
    const { engine } = fixture(() => answer);
    await expect(engine.readPage(PROFILE)).rejects.toThrow(code);
    answer = ok(profile);
    await expect(engine.readPage(PROFILE)).resolves.toMatchObject({ url: PROFILE });
  });

  it("treats a rate limit reported inside a result as one, and a missing profile as not found", async () => {
    await expect(fixture(() => ok({ url: PROFILE, sections: {}, section_errors: { main_profile: { error_type: "rate_limit" } } })).engine.readPage(PROFILE)).rejects.toThrow("linkedin_local_rate_limited");
    await expect(fixture(() => failed("Profile not found. Check the profile URL is correct.")).engine.readPage(PROFILE)).rejects.toThrow("linkedin_not_found");
  });

  it("stops at the daily limit and starts again the next day", async () => {
    let clock = new Date(2026, 0, 5, 12).getTime();
    const { engine, client } = fixture(undefined, { dailyLimit: 2, now: () => clock });
    await engine.readPage(PROFILE); await engine.readPage(PROFILE);
    await expect(engine.readPage(PROFILE)).rejects.toThrow("linkedin_local_daily_limit");
    expect(client.callTool).toHaveBeenCalledTimes(2);
    clock += 24 * 3_600_000;
    await engine.readPage(PROFILE);
  });

  it("closes the browser when idle, reconnects on the next call, and never leaks error text", async () => {
    const { engine, connect, client } = fixture(undefined, { idleMs: 15 });
    await engine.readPage(PROFILE);
    await vi.waitFor(() => expect(client.close).toHaveBeenCalledTimes(1));
    client.callTool.mockRejectedValueOnce(new Error("secret path /Users/x"));
    await expect(engine.readPage(PROFILE)).rejects.toThrow(/^linkedin_local_unavailable$/);
    await engine.readPage(PROFILE);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("refuses work after stop and closes its client", async () => {
    const { engine, client } = fixture();
    await engine.readPage(PROFILE); await engine.stop();
    expect(client.close).toHaveBeenCalled();
    await expect(engine.readPage(PROFILE)).rejects.toThrow("linkedin_local_unavailable");
  });
});
