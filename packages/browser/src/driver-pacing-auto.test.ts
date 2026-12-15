/**
 * The act driver under HYPERCRAWL_HUMANIZE=auto: a mode per action, fast actions on
 * exactly the unpaced code path, friction recorded from the driver's own detections and
 * sticky per host, and the decision visible on `driver.pacing`.
 */

import { afterAll, beforeAll, describe, it, expect } from "vitest";
import type { DriverHandle } from "@hypercrawl/core";
import { looksBlocked } from "@hypercrawl/core";
import type { HumanPage } from "./pacing.js";
import { createDriver, createActDriver, type AriaCapablePage, type HumanHandle } from "./driver.js";
import type { PageDriver } from "./types.js";

const CHALLENGE_HTML =
  "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1>" +
  "<p>Checking your browser before accessing the site.</p><div id=\"challenge-form\"></div></body></html>";

type FakePage = AriaCapablePage & HumanPage & {
  calls: string[];
  setUrl(u: string): void;
  html: string;
  status: number | undefined;
};

/** A fake page that logs every primitive; every target resolves to a handle with a box. */
function fakePage(url = "https://fixture.test/"): FakePage {
  const calls: string[] = [];
  let currentUrl = url;
  const handle = (): HumanHandle => ({
    click: async () => void calls.push("handle.click"),
    fill: async (t: string) => void calls.push(`handle.fill ${t}`),
    type: async (t: string) => void calls.push(`handle.type ${t}`),
    pressEnter: async () => void calls.push("handle.enter"),
    setInputFiles: async () => {},
    boundingBox: async () => ({ x: 100, y: 100, width: 80, height: 24 }),
    scrollIntoView: async () => void calls.push("handle.scrollIntoView"),
  });
  const page = {
    calls,
    html: "<html><body><p>hello</p></body></html>",
    status: undefined as number | undefined,
    setUrl: (u: string) => {
      currentUrl = u;
    },
    url: () => currentUrl,
    title: async () => "t",
    content: async () => page.html,
    navigationResponse: () => (page.status === undefined ? undefined : { status: page.status, contentType: "text/html" }),
    goto: async (u: string) => {
      calls.push(`goto ${u}`);
      currentUrl = u;
    },
    evaluate: async <T,>(): Promise<T> => {
      calls.push("evaluate");
      return { words: 300, width: 1280, height: 800 } as T;
    },
    resolve: async (params: { selector?: string; role?: string; ref?: string }) =>
      params.selector || params.role || params.ref ? (handle() as DriverHandle) : null,
    mouseClick: async (x: number, y: number) => void calls.push(`mouseClick ${Math.round(x)},${Math.round(y)}`),
    mouseMove: async (x: number, y: number) => void calls.push(`mouseMove ${Math.round(x)},${Math.round(y)}`),
    mouseDown: async () => void calls.push("mouseDown"),
    mouseUp: async () => void calls.push("mouseUp"),
    mouseDoubleClick: async () => {},
    mouseDrag: async () => {},
    mouseWheel: async (_dx: number, dy: number) => void calls.push(`wheel ${dy}`),
    keyboardType: async (t: string) => void calls.push(`type ${t}`),
    keyboardPress: async (k: string) => void calls.push(`press ${k}`),
    keyDown: async (k: string) => void calls.push(`down ${k}`),
    keyUp: async (k: string) => void calls.push(`up ${k}`),
    newTab: async () => page,
    bringToFront: async () => {},
    isClosed: () => false,
    screenshotPng: async () => Buffer.from(""),
  } as unknown as FakePage;
  return page;
}

function sleeper(): { sleep: (ms: number) => Promise<void>; slept: number[] } {
  const slept: number[] = [];
  return { slept, sleep: async (ms: number) => void slept.push(Math.max(0, ms)) };
}

const OPEN_ENV = { HYPERCRAWL_QUIET_HOURS: "off", HYPERCRAWL_ACTION_DAILY_CAP: "0" };

/** The anonymous, non-commit script: everything here is fast under auto. */
async function readingScript(driver: PageDriver): Promise<void> {
  await driver.click({ selector: "#a" });
  await driver.click({ x: 40, y: 50 });
  await driver.type({ selector: "#b", text: "hi" });
  await driver.type({ x: 5, y: 6, text: "yo", clear: false });
  await driver.scroll({ direction: "down" });
  await driver.scroll({ direction: "up", amount: 120 });
  await driver.key({ key: "Tab" });
}

const prevWait = { c: process.env.HYPERCRAWL_CHALLENGE_WAIT_MS, s: process.env.HYPERCRAWL_STATIC_BLOCK_WAIT_MS };
beforeAll(() => {
  process.env.HYPERCRAWL_CHALLENGE_WAIT_MS = "0";
  process.env.HYPERCRAWL_STATIC_BLOCK_WAIT_MS = "0";
});
afterAll(() => {
  for (const [k, v] of [["HYPERCRAWL_CHALLENGE_WAIT_MS", prevWait.c], ["HYPERCRAWL_STATIC_BLOCK_WAIT_MS", prevWait.s]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("auto -> fast == unpaced", () => {
  it("an anonymous reading script under auto (the default) gives exactly the unpaced call sequence and sleeps nothing", async () => {
    const plain = fakePage();
    await readingScript(createDriver(plain));
    for (const env of [{}, { HYPERCRAWL_HUMANIZE: "auto" }]) {
      const page = fakePage();
      const { sleep, slept } = sleeper();
      const driver = createActDriver(page, { session: "s", env: { ...OPEN_ENV, ...env }, sleep });
      await readingScript(driver);
      expect(page.calls).toEqual(plain.calls);
      expect(slept).toEqual([]);
      expect(driver.pacing?.last).toMatchObject({ mode: "off" });
      expect(driver.pacing?.counts).toEqual({ off: 7, light: 0, full: 0 });
    }
    expect(plain.calls.some((c) => c.startsWith("mouseMove"))).toBe(false);
  });

  it("fast is the same as off", async () => {
    const plain = fakePage();
    await readingScript(createDriver(plain));
    const page = fakePage();
    await readingScript(createActDriver(page, { session: "s", env: { HYPERCRAWL_HUMANIZE: "fast" } }));
    expect(page.calls).toEqual(plain.calls);
  });
});

describe("auto picks careful / safe when the situation calls for it", () => {
  it("account-bound page (account key) -> careful: curved moves, and the reason says why", async () => {
    const page = fakePage();
    const { sleep, slept } = sleeper();
    const driver = createActDriver(page, { account: "acct", session: "s", env: OPEN_ENV, sleep });
    await driver.click({ selector: "#a" });
    expect(page.calls.filter((c) => c.startsWith("mouseMove")).length).toBeGreaterThanOrEqual(3);
    expect(slept.length).toBeGreaterThan(0);
    expect(driver.pacing?.last).toMatchObject({ mode: "light", action: "click", host: "fixture.test" });
    expect(driver.pacing?.last?.reason).toMatch(/account-bound/);
  });

  it("a saved session without an account key is account-bound too", async () => {
    const page = fakePage();
    const driver = createActDriver(page, { accountBound: true, session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await driver.scroll({ direction: "down" });
    expect(driver.pacing?.last?.mode).toBe("light");
  });

  it("account-bound on a safe host -> safe; anonymous on the same host stays fast", async () => {
    const page = fakePage("https://www.linkedin.com/feed/");
    const driver = createActDriver(page, { account: "acct", session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last).toMatchObject({ mode: "full" });
    const anon = createActDriver(fakePage("https://www.linkedin.com/feed/"), { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await anon.click({ selector: "#a" });
    expect(anon.pacing?.last?.mode).toBe("off");
  });

  it("commit actions are at least careful on an anonymous page: submit, Enter, a commit-named control, an explicit commit", async () => {
    const commits: Array<[string, (d: PageDriver) => Promise<unknown>]> = [
      ["type+submit", (d) => d.type({ selector: "#q", text: "x", submit: true })],
      ["Enter", (d) => d.key({ key: "Enter" })],
      ["Post button", (d) => d.click({ role: "button", text: "Post" })],
      ["explicit", (d) => d.click({ selector: "#go", commit: true })],
    ];
    for (const [label, act] of commits) {
      const page = fakePage();
      const driver = createActDriver(page, { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
      await act(driver);
      expect(driver.pacing?.last?.mode, label).toBe("light");
      expect(driver.pacing?.last?.reason, label).toMatch(/commit/);
    }
    // A non-commit name stays fast.
    const d = createActDriver(fakePage(), { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await d.click({ role: "link", text: "Next page" });
    expect(d.pacing?.last?.mode).toBe("off");
  });

  it("HYPERCRAWL_HUMANIZE_FULL_HOSTS -> safe for anonymous actions too", async () => {
    const driver = createActDriver(fakePage(), {
      session: "s",
      env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE_FULL_HOSTS: "fixture.test" },
      sleep: sleeper().sleep,
    });
    await driver.scroll({ direction: "down" });
    expect(driver.pacing?.last).toMatchObject({ mode: "full" });
  });
});

describe("friction escalates the host to safe for the rest of the session", () => {
  it("noteFriction on a host makes its actions safe, sticky; other hosts stay fast", async () => {
    const page = fakePage();
    const driver = createActDriver(page, { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("off");
    driver.pacing!.noteFriction("fixture.test", "rate_limit");
    for (let i = 0; i < 5; i++) {
      await driver.scroll({ direction: "down" });
      expect(driver.pacing?.last?.mode).toBe("full");
      expect(driver.pacing?.last?.reason).toContain("rate_limit");
    }
    page.setUrl("https://other.test/");
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("off");
    expect(driver.pacing?.friction("fixture.test")).toEqual(["rate_limit"]);
  });

  it("a challenge page seen on navigation is recorded as friction for its host", async () => {
    expect(looksBlocked(CHALLENGE_HTML)).toBe(true);
    const page = fakePage();
    page.html = CHALLENGE_HTML;
    const driver = createActDriver(page, { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await driver.navigate({ url: "https://guarded.test/start" });
    expect(driver.pacing?.friction("guarded.test")).toEqual(["challenge"]);
    page.html = "<html><body><p>ok now</p></body></html>";
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last).toMatchObject({ mode: "full", host: "guarded.test" });
    expect(driver.pacing?.last?.reason).toContain("challenge");
  });

  it("a 429 navigation is recorded as rate_limit friction", async () => {
    const page = fakePage();
    page.status = 429;
    const driver = createActDriver(page, { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await driver.navigate({ url: "https://busy.test/" });
    expect(driver.pacing?.friction("busy.test")).toContain("rate_limit");
  });

  it("a normal page records no friction", async () => {
    const page = fakePage();
    const driver = createActDriver(page, { session: "s", env: OPEN_ENV, sleep: sleeper().sleep });
    await driver.navigate({ url: "https://calm.test/" });
    expect(driver.pacing?.friction("calm.test")).toEqual([]);
  });

  it("a pacing refusal is recorded as friction on the host", async () => {
    const page = fakePage();
    const driver = createActDriver(page, {
      account: "acct-refusal",
      session: "s",
      env: { HYPERCRAWL_QUIET_HOURS: "off", HYPERCRAWL_ACTION_DAILY_CAP: "1" },
      sleep: sleeper().sleep,
    });
    await driver.click({ selector: "#a" });
    await expect(driver.click({ selector: "#a" })).rejects.toMatchObject({ code: "pacing_refused" });
    expect(driver.pacing?.friction("fixture.test")).toEqual(["pacing_refused"]);
  });
});

describe("explicit settings stay hard overrides", () => {
  it("light paces every action and friction does not escalate it", async () => {
    const page = fakePage();
    const driver = createActDriver(page, { session: "s", env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE: "careful" }, sleep: sleeper().sleep });
    await driver.click({ selector: "#a" });
    expect(page.calls.some((c) => c.startsWith("mouseMove"))).toBe(true);
    expect(driver.pacing?.last).toMatchObject({ mode: "light" });
    driver.pacing!.noteFriction("fixture.test", "challenge");
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("light");
  });

  it("safe is full on every host", async () => {
    const driver = createActDriver(fakePage(), { session: "s", env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE: "safe" }, sleep: sleeper().sleep });
    await driver.scroll({ direction: "down" });
    expect(driver.pacing?.last?.mode).toBe("full");
  });

  it("off has no pacing state at all", () => {
    expect(createActDriver(fakePage(), { session: "s", env: { HYPERCRAWL_HUMANIZE: "off" } }).pacing).toBeUndefined();
  });
});
