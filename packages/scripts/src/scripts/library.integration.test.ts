/**
 * Every library script end to end over a REAL Chromium (keyless PageDriver),
 * against its hand-written loopback fixture site. Nothing leaves 127.0.0.1 and
 * no real account is involved. Per script: author on v1, dry run commits
 * nothing, confirm returns a verified permalink, a replay with the same inputs
 * is a duplicate (site receipts unchanged), the minor redesign heals, the major
 * redesign stops with needs_reauthoring. The 20-run measurement lives in
 * bench/exp/action-scripts.ts and uses the same harness.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import { launchTestChromium } from "../chromium-test-helpers.js";
import { fromPageDriver, type ScriptDriver } from "../driver.js";
import { InMemoryIdempotencyStore } from "../idempotency.js";
import { runScript } from "../runtime.js";
import type { Script } from "../schema.js";
import { startSite, type RunningSite } from "../__fixtures__/sites/server.js";
import { FIXTURE_CASES } from "../__fixtures__/sites/harness.js";
import { AppSite } from "../__fixtures__/sites/app-site.js";
import { FormSite } from "../__fixtures__/sites/form-site.js";
import { RedditSite } from "../__fixtures__/sites/reddit-site.js";
import { LinkedInSite } from "../__fixtures__/sites/linkedin-site.js";
import { XSite } from "../__fixtures__/sites/x-site.js";
import type { FixtureSite } from "../__fixtures__/sites/server.js";
import type { InputValues } from "../schema.js";
import { authorScript, interpretLoginCheck, libraryEntry } from "./index.js";

let browser: Browser | null = null;
let page: Page;
let driver: ScriptDriver;

beforeAll(async () => {
  browser = (await launchTestChromium()).browser;
  if (!browser) return;
  page = await browser.newPage();
  driver = fromPageDriver(createPlaywrightDriver(page));
}, 60000);

afterAll(async () => {
  await browser?.close();
});

describe.each(FIXTURE_CASES.filter((c) => c.scriptId !== "login.check"))("$scriptId over its fixture site", (c) => {
  let running: RunningSite;
  let script: Script;
  const store = new InMemoryIdempotencyStore();

  beforeAll(async () => {
    running = await startSite(c.makeSite());
    if (!browser) return;
    script = await authorScript(libraryEntry(c.scriptId)!, driver, { base: running.base, host: "127.0.0.1", inputs: c.authorInputs(running.base) });
  }, 30000);
  afterAll(() => running.close());

  it("dry run stops before the irreversible step and the site receives nothing", async (ctx) => {
    if (!browser) ctx.skip();
    const inputs = c.inputs(running.base, 0, "it");
    const r = await runScript(script, inputs, { driver });
    expect(r.status).toBe("dry_run");
    expect(c.receiptsFor(running.site, inputs)).toBe(0);
  }, 30000);

  it("confirm commits once and returns a verified permalink", async (ctx) => {
    if (!browser) ctx.skip();
    const inputs = c.inputs(running.base, 0, "it");
    const r = await runScript(script, inputs, { driver, mode: "confirm", store });
    expect(r.status, JSON.stringify(r)).toBe("succeeded");
    if (r.status === "succeeded") {
      expect(r.structure[0]?.decision).toBe("reuse");
      expect(c.permalinkOk(running.site, running.base, r.resultUrl, inputs)).toBe(true);
    }
    expect(c.receiptsFor(running.site, inputs)).toBe(1);
  }, 30000);

  it("replaying the same inputs is a duplicate and commits nothing", async (ctx) => {
    if (!browser) ctx.skip();
    const inputs = c.inputs(running.base, 0, "it");
    const r = await runScript(script, inputs, { driver, mode: "confirm", store });
    expect(r.status).toBe("duplicate");
    expect(c.receiptsFor(running.site, inputs)).toBe(1);
  }, 30000);

  it("heals over the minor redesign (renamed classes and ids, same roles and labels)", async (ctx) => {
    if (!browser) ctx.skip();
    running.site.variant = "minor";
    const inputs = c.inputs(running.base, 1, "it");
    const r = await runScript(script, inputs, { driver, mode: "confirm", store });
    expect(r.status, JSON.stringify(r)).toBe("succeeded");
    if (r.status === "succeeded") {
      expect(r.structure[0]?.decision).toBe("heal");
      expect(r.healed).toBe(true);
      expect(c.permalinkOk(running.site, running.base, r.resultUrl, inputs)).toBe(true);
    }
    expect(c.receiptsFor(running.site, inputs)).toBe(1);
  }, 30000);

  it("stops with needs_reauthoring on the major redesign and commits nothing", async (ctx) => {
    if (!browser) ctx.skip();
    running.site.variant = "major";
    const inputs = c.inputs(running.base, 2, "it");
    const r = await runScript(script, inputs, { driver, mode: "confirm", store });
    expect(r.status).toBe("needs_reauthoring");
    expect(c.receiptsFor(running.site, inputs)).toBe(0);
    running.site.variant = "v1";
  }, 30000);
});

/**
 * The on-page duplicate check counts only the signed-in account's own post with
 * exactly this text. Text that someone else posted, a short text that appears
 * inside another post, or a phrase quoted from the parent is not a duplicate.
 */
const NOT_DUPLICATES: Array<{ scriptId: string; site: () => FixtureSite; inputs: (base: string) => InputValues[]; author: (base: string) => InputValues }> = [
  {
    scriptId: "x.post",
    site: () => new XSite(),
    // The seed post (by @someone) is on the home timeline.
    inputs: () => [{ text: "Seed thread post about fixtures" }, { text: "fixtures" }],
    author: () => ({}),
  },
  {
    scriptId: "x.reply",
    site: () => new XSite(),
    // The parent status reads "Seed thread post about fixtures".
    inputs: (b) => [{ statusUrl: `${b}/someone/status/500`, text: "thread post about" }, { statusUrl: `${b}/someone/status/500`, text: "Seed thread post about fixtures" }],
    author: (b) => ({ statusUrl: `${b}/someone/status/500` }),
  },
  {
    scriptId: "reddit.comment",
    site: () => new RedditSite(),
    // The seed comment "First!" is by other_user.
    inputs: (b) => [{ threadUrl: `${b}/r/fixturelab/comments/abc12/welcome_thread/`, text: "First!" }, { threadUrl: `${b}/r/fixturelab/comments/abc12/welcome_thread/`, text: "First" }],
    author: (b) => ({ threadUrl: `${b}/r/fixturelab/comments/abc12/welcome_thread/` }),
  },
  {
    scriptId: "linkedin.post",
    site: () => new LinkedInSite(),
    // The seed update "Welcome to the fixture feed" is someone else's.
    inputs: () => [{ text: "Welcome to the fixture feed" }, { text: "Welcome" }],
    author: () => ({}),
  },
];

describe.each(NOT_DUPLICATES)("$scriptId: the on-page duplicate check", (c) => {
  let running: RunningSite;
  let script: Script;

  beforeAll(async () => {
    running = await startSite(c.site());
    if (!browser) return;
    script = await authorScript(libraryEntry(c.scriptId)!, driver, { base: running.base, host: "127.0.0.1", inputs: c.author(running.base) });
  }, 30000);
  afterAll(() => running.close());

  it("does not count someone else's post, or a post that merely contains the text", async (ctx) => {
    if (!browser) ctx.skip();
    for (const inputs of c.inputs(running.base)) {
      const text = String(inputs.text);
      const before = running.site.receipts.filter((r) => r.text === text).length;
      const r = await runScript(script, inputs, { driver, mode: "confirm", store: new InMemoryIdempotencyStore() });
      expect(r.status, `${text}: ${JSON.stringify(r)}`).toBe("succeeded");
      expect(running.site.receipts.filter((r) => r.text === text).length).toBe(before + 1);
    }
  }, 60000);

  it("still finds the account's own post with exactly this text when the receipt store is gone", async (ctx) => {
    if (!browser) ctx.skip();
    const inputs = c.inputs(running.base)[0]!;
    const text = String(inputs.text);
    const before = running.site.receipts.filter((r) => r.text === text).length;
    const r = await runScript(script, inputs, { driver, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("duplicate");
    if (r.status === "duplicate") expect(r.previous.status).toBe("found_on_page");
    expect(running.site.receipts.filter((r) => r.text === text).length).toBe(before);
  }, 30000);
});

describe("failure paths commit nothing silently", () => {
  it("form: invalid email is caught by the page, the run fails, the server receives nothing", async (ctx) => {
    if (!browser) ctx.skip();
    const running = await startSite(new FormSite());
    try {
      const script = await authorScript(libraryEntry("form.contact")!, driver, { base: running.base, host: "127.0.0.1" });
      const r = await runScript(script, { name: "A", email: "not-an-email", topic: "sales", message: "A long enough message." }, {
        driver, mode: "confirm", store: new InMemoryIdempotencyStore(), verifyTimeoutMs: 500,
      });
      expect(r.status).toBe("failed");
      expect(running.site.receipts).toEqual([]);
      expect(await page.locator('[aria-invalid="true"]').count()).toBeGreaterThan(0);
    } finally {
      await running.close();
    }
  }, 30000);

  it("reddit post to a community the account does not own fails", async (ctx) => {
    if (!browser) ctx.skip();
    const running = await startSite(new RedditSite());
    try {
      const script = await authorScript(libraryEntry("reddit.post")!, driver, { base: running.base, host: "127.0.0.1", inputs: { subreddit: "fixturelab" } });
      const r = await runScript(script, { subreddit: "someoneelse", title: "Nope", body: "x" }, {
        driver, mode: "confirm", store: new InMemoryIdempotencyStore(), verifyTimeoutMs: 500,
      });
      expect(r.status).toBe("failed");
      expect(running.site.receipts).toEqual([]);
    } finally {
      await running.close();
    }
  }, 30000);
});

describe("login.check over its fixture app", () => {
  let running: RunningSite<AppSite>;
  let script: Script;
  const entry = libraryEntry("login.check")!;

  beforeAll(async () => {
    running = await startSite(new AppSite());
    if (!browser) return;
    script = await authorScript(entry, driver, { base: running.base, host: "127.0.0.1" });
  }, 30000);
  afterAll(() => running.close());

  const check = async () => interpretLoginCheck(entry, await runScript(script, {}, { driver }), driver);

  it("signed in: logged_in with the account and the home URL", async (ctx) => {
    if (!browser) ctx.skip();
    expect(await check()).toEqual({ state: "logged_in", account: "@fixture_user", url: `${running.base}/home` });
  });

  it("signed out (redirect to the sign-in page): logged_out", async (ctx) => {
    if (!browser) ctx.skip();
    running.site.loggedIn = false;
    expect(await check()).toMatchObject({ state: "logged_out", reason: "login_url" });
  });

  it("signed out (wall served in place at /home): logged_out, not a redesign", async (ctx) => {
    if (!browser) ctx.skip();
    running.site.wallInPlace = true;
    expect(await check()).toMatchObject({ state: "logged_out", reason: "login_wall" });
    running.site.wallInPlace = false;
    running.site.loggedIn = true;
  });

  it("minor redesign heals; major redesign needs re-authoring", async (ctx) => {
    if (!browser) ctx.skip();
    running.site.variant = "minor";
    expect(await check()).toMatchObject({ state: "logged_in", account: "@fixture_user" });
    running.site.variant = "major";
    expect(await check()).toMatchObject({ state: "needs_reauthoring" });
    running.site.variant = "v1";
  });
});
