/**
 * The act driver under HYPERCRAWL_HUMANIZE=auto with HYPERCRAWL_HUMANIZE_ESCALATION
 * (Phase 8 C5): stepwise raises a host's floor one level per friction incident, per host,
 * never below the policy minimum and with no decay; sticky (the default) is unchanged.
 */

import { afterAll, beforeAll, describe, it, expect } from "vitest";
import type { DriverHandle } from "@hypercrawl/core";
import type { HumanPage } from "./pacing.js";
import { createActDriver, type AriaCapablePage, type HumanHandle } from "./driver.js";

const CHALLENGE_HTML =
  "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1>" +
  "<p>Checking your browser before accessing the site.</p><div id=\"challenge-form\"></div></body></html>";

type FakePage = AriaCapablePage & HumanPage & { setUrl(u: string): void; html: string };

function fakePage(url = "https://fixture.test/"): FakePage {
  let currentUrl = url;
  const handle = (): HumanHandle => ({
    click: async () => {},
    fill: async () => {},
    type: async () => {},
    pressEnter: async () => {},
    setInputFiles: async () => {},
    boundingBox: async () => ({ x: 100, y: 100, width: 80, height: 24 }),
    scrollIntoView: async () => {},
  });
  const page = {
    html: "<html><body><p>hello</p></body></html>",
    setUrl: (u: string) => {
      currentUrl = u;
    },
    url: () => currentUrl,
    title: async () => "t",
    content: async () => page.html,
    navigationResponse: () => undefined,
    goto: async (u: string) => {
      currentUrl = u;
    },
    evaluate: async <T,>(): Promise<T> => ({ words: 300, width: 1280, height: 800 }) as T,
    resolve: async (params: { selector?: string; role?: string; ref?: string }) =>
      params.selector || params.role || params.ref ? (handle() as DriverHandle) : null,
    mouseClick: async () => {},
    mouseMove: async () => {},
    mouseDown: async () => {},
    mouseUp: async () => {},
    mouseDoubleClick: async () => {},
    mouseDrag: async () => {},
    mouseWheel: async () => {},
    keyboardType: async () => {},
    keyboardPress: async () => {},
    keyDown: async () => {},
    keyUp: async () => {},
    newTab: async () => page,
    bringToFront: async () => {},
    isClosed: () => false,
    screenshotPng: async () => Buffer.from(""),
  } as unknown as FakePage;
  return page;
}

const sleep = async (): Promise<void> => {};
const OPEN_ENV = { HYPERCRAWL_QUIET_HOURS: "off", HYPERCRAWL_ACTION_DAILY_CAP: "0" };
const STEPWISE = { ...OPEN_ENV, HYPERCRAWL_HUMANIZE_ESCALATION: "stepwise" };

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

describe("stepwise escalation in the act driver", () => {
  it("each incident raises the host one level: fast -> careful -> safe", async () => {
    const driver = createActDriver(fakePage(), { session: "s", env: STEPWISE, sleep });
    await driver.scroll({ direction: "down" });
    expect(driver.pacing?.last?.mode).toBe("off");
    driver.pacing!.noteFriction("fixture.test", "challenge");
    await driver.scroll({ direction: "down" });
    expect(driver.pacing?.last?.mode).toBe("light");
    expect(driver.pacing?.last?.reason).toContain("challenge");
    // The same kind again is a second incident.
    driver.pacing!.noteFriction("fixture.test", "challenge");
    await driver.scroll({ direction: "down" });
    expect(driver.pacing?.last?.mode).toBe("full");
    expect(driver.pacing?.incidents("fixture.test")).toBe(2);
    expect(driver.pacing?.friction("fixture.test")).toEqual(["challenge"]);
  });

  it("the floor is per host: friction on one host leaves others fast", async () => {
    const page = fakePage();
    const driver = createActDriver(page, { session: "s", env: STEPWISE, sleep });
    driver.pacing!.noteFriction("fixture.test", "rate_limit");
    page.setUrl("https://other.test/");
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("off");
    expect(driver.pacing?.incidents("other.test")).toBe(0);
    page.setUrl("https://fixture.test/x");
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("light");
  });

  it("a challenge page seen on navigation counts as one incident", async () => {
    const page = fakePage();
    page.html = CHALLENGE_HTML;
    const driver = createActDriver(page, { session: "s", env: STEPWISE, sleep });
    await driver.navigate({ url: "https://guarded.test/start" });
    expect(driver.pacing?.incidents("guarded.test")).toBe(1);
    page.html = "<html><body><p>ok</p></body></html>";
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last).toMatchObject({ mode: "light", host: "guarded.test" });
  });

  it("never below the policy minimum: an account-bound page on a safe host stays safe after one incident", async () => {
    const driver = createActDriver(fakePage("https://www.linkedin.com/feed/"), { account: "acct", session: "s", env: STEPWISE, sleep });
    driver.pacing!.noteFriction("www.linkedin.com", "unverified");
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("full");
  });

  it("does not decay: one incident keeps the host careful through many clean actions", async () => {
    const driver = createActDriver(fakePage(), { session: "s", env: STEPWISE, sleep });
    driver.pacing!.noteFriction("fixture.test", "challenge");
    for (let i = 0; i < 60; i++) await driver.scroll({ direction: i % 2 ? "up" : "down", amount: 10 });
    expect(driver.pacing?.counts).toEqual({ off: 0, light: 60, full: 0 });
  });
});

describe("sticky escalation (the default) is unchanged", () => {
  for (const [label, env] of [["unset", OPEN_ENV], ["sticky", { ...OPEN_ENV, HYPERCRAWL_HUMANIZE_ESCALATION: "sticky" }]] as const) {
    it(`${label}: one incident sends the host straight to safe`, async () => {
      const driver = createActDriver(fakePage(), { session: "s", env, sleep });
      driver.pacing!.noteFriction("fixture.test", "challenge");
      await driver.scroll({ direction: "down" });
      expect(driver.pacing?.last?.mode).toBe("full");
      expect(driver.pacing?.incidents("fixture.test")).toBe(1);
    });
  }

  it("escalation does not touch the explicit hard overrides", async () => {
    const driver = createActDriver(fakePage(), { session: "s", env: { ...STEPWISE, HYPERCRAWL_HUMANIZE: "careful" }, sleep });
    driver.pacing!.noteFriction("fixture.test", "challenge");
    driver.pacing!.noteFriction("fixture.test", "challenge");
    await driver.click({ selector: "#a" });
    expect(driver.pacing?.last?.mode).toBe("light");
  });
});
