import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenedBrowser } from "./guided-login.js";
import { createLinkedInVmProfiles } from "./guided-login.js";
import { LinkedInProfileBusyError, LinkedInVmProfiles, linkedInProfileRoot } from "./linkedin-vm-profile.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hc-li-profile-"));
  roots.push(dir);
  return dir;
}

function fakeBrowser(): OpenedBrowser {
  return {
    page: { goto: vi.fn(), screenshot: vi.fn(), mouse: { click: vi.fn() }, keyboard: { type: vi.fn(), press: vi.fn() }, evaluate: vi.fn() },
    cookies: async () => [],
    close: vi.fn(async () => {}),
  };
}

async function profiles(exits: Record<string, string> = { A: "http://u:p@exit-a:1", B: "http://u:p@exit-b:1" }) {
  const dir = await root();
  const launch = vi.fn(async (_input: { userDataDir: string; proxyUrl: string; headless: boolean; userAgent?: string }): Promise<OpenedBrowser> => fakeBrowser());
  const resolveExit = vi.fn((tenantId: string) => {
    const exit = exits[tenantId];
    if (!exit) throw new Error("no residential proxy is configured");
    return exit;
  });
  return { dir, launch, resolveExit, store: new LinkedInVmProfiles({ root: dir, resolveExit, launch }) };
}

describe("LinkedIn server profile", () => {
  it("gives each tenant its own hashed directory under the root", async () => {
    const { store, dir } = await profiles();
    const a = store.dirFor("A");
    const b = store.dirFor("B");
    expect(a).not.toBe(b);
    for (const p of [a, b, store.dirFor("../../etc"), store.dirFor("A/../B")]) {
      expect(p.startsWith(`${dir}/tenant-`)).toBe(true);
      expect(p.slice(dir.length + 1)).toMatch(/^tenant-[0-9a-f]{32}$/);
    }
    expect(() => store.dirFor("")).toThrow(/tenant/);
  });

  it("logs in through the tenant's sticky exit in a visible persistent profile and pins that exit", async () => {
    const { store, launch, dir } = await profiles();
    const opened = await store.open("A", { mode: "login", headless: false, wait: false });
    expect(launch).toHaveBeenCalledWith({ userDataDir: store.dirFor("A"), proxyUrl: "http://u:p@exit-a:1", headless: false, identity: expect.objectContaining({ id: "A:linkedin.com:vm-profile" }) });
    expect((await stat(store.dirFor("A"))).mode & 0o777).toBe(0o700);
    const pin = await readFile(`${store.dirFor("A")}.exit.json`, "utf8");
    expect(pin).not.toContain("exit-a");
    expect(pin).not.toContain("u:p");
    await opened.close();
    await opened.close();
    expect(opened.browser.close).toHaveBeenCalledTimes(1);
    // The profile, its exit pin, and the last-use marker storage cleanup reads.
    expect((await readdir(dir)).map((n) => n.replace(/^tenant-[0-9a-f]+/, "P")).sort()).toEqual(["P", "P.exit.json", "P.used"]);
  });

  it("refuses a read before any sign-in, without launching a browser", async () => {
    const { store, launch } = await profiles();
    await expect(store.open("A", { mode: "read", headless: true, wait: true })).rejects.toThrow(/LinkedIn guided login/);
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses a read when the exit changed since sign-in", async () => {
    const exits = { A: "http://u:p@exit-a:1" };
    const { store, launch } = await profiles(exits);
    await (await store.open("A", { mode: "login", headless: false, wait: false })).close();
    exits.A = "http://u:p@exit-z:1";
    await expect(store.open("A", { mode: "read", headless: true, wait: true })).rejects.toThrow(/exit .* changed/);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("tenant B can never open tenant A's profile, even when A has signed in", async () => {
    const { store, launch } = await profiles();
    await (await store.open("A", { mode: "login", headless: false, wait: false })).close();
    await expect(store.open("B", { mode: "read", headless: true, wait: true })).rejects.toThrow(/no LinkedIn sign-in/);
    const b = await store.open("B", { mode: "login", headless: false, wait: false });
    expect(launch.mock.calls.at(-1)![0]).toMatchObject({ userDataDir: store.dirFor("B"), proxyUrl: "http://u:p@exit-b:1" });
    expect(store.dirFor("B")).not.toBe(store.dirFor("A"));
    await b.close();
  });

  it("is single-writer per tenant: a login fails fast, a read queues, other tenants are free", async () => {
    const { store } = await profiles();
    await (await store.open("A", { mode: "login", headless: false, wait: false })).close();
    const first = await store.open("A", { mode: "read", headless: true, wait: true });
    await expect(store.open("A", { mode: "login", headless: false, wait: false })).rejects.toBeInstanceOf(LinkedInProfileBusyError);
    const other = await store.open("B", { mode: "login", headless: false, wait: false });
    let second: Awaited<ReturnType<typeof store.open>> | undefined;
    const queued = store.open("A", { mode: "read", headless: true, wait: true }).then((p) => (second = p));
    await new Promise((r) => setTimeout(r, 10));
    expect(second).toBeUndefined();
    await first.close();
    await queued;
    expect(second).toBeDefined();
    await second!.close();
    await other.close();
  });

  it("a queued read gives up after its wait budget", async () => {
    const { store } = await profiles();
    const held = await store.open("A", { mode: "login", headless: false, wait: false });
    await expect(store.open("A", { mode: "read", headless: true, wait: true, waitMs: 5 })).rejects.toBeInstanceOf(LinkedInProfileBusyError);
    await held.close();
  });

  it("runs on the generic profile store: same directory as before, seed() with a user agent that reads reuse", async () => {
    const { store, launch, dir } = await profiles();
    expect(store.dirFor("A")).toBe(join(dir, `tenant-${createHash("sha256").update("linkedin:A").digest("hex").slice(0, 32)}`));
    const ua = "Mozilla/5.0 (fixture) Chrome/141.0.0.0";
    launch.mockImplementation(async () => ({ ...fakeBrowser(), addCookies: vi.fn(async () => {}), removeCookies: vi.fn(async () => {}) }));
    await store.seed("A", { cookies: [{ name: "li_at", value: "v", domain: ".linkedin.com", path: "/" }], userAgent: ua, verify: async () => undefined });
    await (await store.open("A", { mode: "read", headless: true, wait: true })).close();
    expect(launch.mock.calls.map((c) => c[0].userAgent)).toEqual([ua, ua]);
    await expect(store.open("B", { mode: "read", headless: true, wait: true })).rejects.toThrow(/no LinkedIn sign-in/);
  });

  it("releases the lock and launches nothing when there is no exit", async () => {
    const { store, launch } = await profiles({});
    await expect(store.open("A", { mode: "login", headless: false, wait: false })).rejects.toThrow(/no residential proxy/);
    await expect(store.open("A", { mode: "login", headless: false, wait: false })).rejects.toThrow(/no residential proxy/);
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("LinkedIn profile configuration", () => {
  it("is off when unset and fails loudly on a relative path", () => {
    expect(linkedInProfileRoot({})).toBeUndefined();
    expect(linkedInProfileRoot({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: "  " })).toBeUndefined();
    expect(linkedInProfileRoot({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: "/var/lib/hc/li" })).toBe("/var/lib/hc/li");
    expect(() => linkedInProfileRoot({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: "profiles" })).toThrow(/absolute path/);
    expect(createLinkedInVmProfiles({})).toBeUndefined();
  });

  it("shares one instance (and so one lock) per root across logins and reads", async () => {
    const dir = await root();
    const env = { HYPERCRAWL_LINKEDIN_PROFILE_DIR: dir, HYPERCRAWL_PROXIES: "http://u:p@res.test:12321" };
    expect(createLinkedInVmProfiles(env)).toBe(createLinkedInVmProfiles({ ...env }));
  });

  it("uses the real sticky-exit assignment and refuses the server's own IP", async () => {
    const resolver = (p: unknown) => (p as { deps: { resolveExit(t: string): Promise<string> | string } }).deps.resolveExit;
    const none = createLinkedInVmProfiles({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: await root() })!;
    await expect(none.open("A", { mode: "login", headless: false, wait: false })).rejects.toThrow(/no residential proxy/);

    const sticky = resolver(createLinkedInVmProfiles({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: await root(), HYPERCRAWL_PROXIES: "http://user-{session}:p@sticky.test:9000" }));
    const a1 = await sticky("A");
    expect(a1).toMatch(/^http:\/\/user-[0-9a-f]{12}:p@sticky\.test:9000$/);
    expect(await sticky("A")).toBe(a1);
    expect(await sticky("B")).not.toBe(a1);
    const fixed = resolver(createLinkedInVmProfiles({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: await root(), HYPERCRAWL_PROXIES: "http://u:p@res.test:12321,http://u:p@res2.test:12322" }));
    expect(["http://u:p@res.test:12321", "http://u:p@res2.test:12322"]).toContain(await fixed("A"));
  });
});
