import { describe, it, expect } from "vitest";
import { getBackend } from "./registry.js";
import type {
  BrowserBackend,
  BackendId,
  EnginePage,
  OpenPageSpec,
  OpenedPage,
} from "./types.js";
import type { OpenedDrivablePage } from "./driver-types.js";

/**
 * The BrowserBackend contract is what lets the shared capture pipeline run over EITHER
 * runtime: a backend must expose a literal `id`, an `open(spec) -> { page, close }` that
 * hands back a page satisfying the engine's structural surfaces, and an `executablePath()`
 * that returns a string-or-null. This suite verifies the contract WITHOUT a real browser by
 * parameterizing a single shared assertion set over a fake-injected backend variant plus the
 * two real singleton instances (their static surface only — open() is exercised by the gated
 * smoke and by puppeteer.test.ts via mocks).
 */

/**
 * A structural EnginePage fake: every method the engine's surfaces
 * (ActionablePage/NavigablePage/ChallengePage/ResponseEmitter + content/url/title) require,
 * implemented as no-ops. If a surface member is missing this object won't type-check as an
 * EnginePage, so the test file itself is the contract conformance check for the page shape.
 */
function fakeEnginePage(html = "<html>fake</html>"): EnginePage {
  const page: EnginePage = {
    // ActionablePage
    click: async () => undefined,
    fill: async () => undefined,
    evaluate: async () => undefined,
    waitForSelector: async () => undefined,
    waitForTimeout: async () => undefined,
    // NavigablePage
    goto: async () => undefined,
    // ChallengePage + content
    content: async () => html,
    // ResponseEmitter
    on: () => undefined,
    // EnginePage extras
    url: () => "https://fake.test/",
    title: async () => "fake",
  };
  return page;
}

/**
 * A fake backend that satisfies BrowserBackend purely structurally — no real launch. It
 * records the last spec it was opened with and whether close() ran, so the contract test can
 * assert open()/close() round-trip behavior without any browser. This is the "fake-injected
 * variant" the spec calls for: the parameterized contract assertions run identically over it.
 */
class FakeBackend implements BrowserBackend {
  readonly id: BackendId;
  lastSpec: OpenPageSpec | null = null;
  closed = false;
  constructor(id: BackendId, private readonly installedPath: string | null) {
    this.id = id;
  }
  async open(spec: OpenPageSpec): Promise<OpenedPage> {
    this.lastSpec = spec;
    const page = fakeEnginePage("<html>opened</html>");
    return {
      page,
      close: async (): Promise<void> => {
        this.closed = true;
      },
    };
  }
  // The drive/agent + learn opener: records the spec and hands back the same structural
  // EnginePage plus `rawPage` (the same object) and a working close(), mirroring open().
  async openDrivable(spec: OpenPageSpec): Promise<OpenedDrivablePage> {
    this.lastSpec = spec;
    const page = fakeEnginePage("<html>drivable</html>");
    return {
      page,
      rawPage: page,
      close: async (): Promise<void> => {
        this.closed = true;
      },
    };
  }
  executablePath(): string | null {
    return this.installedPath;
  }
}

/**
 * Assertions every BrowserBackend (fake or real) must satisfy on its STATIC surface — the
 * parts checkable without launching a browser. Run over both the fake variant and the two
 * real singletons.
 */
function assertBackendSurface(backend: BrowserBackend, expectedId: BackendId): void {
  expect(backend.id).toBe(expectedId);
  // open is the one-arg page-opener; openDrivable is the one-arg drive/agent opener;
  // executablePath is the zero-arg install probe.
  expect(typeof backend.open).toBe("function");
  expect(backend.open.length).toBe(1);
  expect(typeof backend.openDrivable).toBe("function");
  expect(backend.openDrivable.length).toBe(1);
  expect(typeof backend.executablePath).toBe("function");
  expect(backend.executablePath.length).toBe(0);
  // executablePath returns string-or-null (never throws, never undefined) on a real instance.
  const ep = backend.executablePath();
  expect(ep === null || typeof ep === "string").toBe(true);
}

describe("BrowserBackend contract — static surface", () => {
  const cases: Array<[string, BrowserBackend, BackendId]> = [
    ["fake-injected variant", new FakeBackend("puppeteer", "/fake/chrome"), "puppeteer"],
    ["real playwright singleton", getBackend("playwright"), "playwright"],
    ["real puppeteer singleton", getBackend("puppeteer"), "puppeteer"],
  ];

  it.each(cases)("%s satisfies the contract surface", (_label, backend, expectedId) => {
    assertBackendSurface(backend, expectedId);
  });
});

describe("BrowserBackend contract — open()/close() round-trip (fake variant)", () => {
  it("open(spec) records the spec and returns an EnginePage + working close()", async () => {
    const backend = new FakeBackend("playwright", null);
    const spec: OpenPageSpec = { headless: false, stealth: true, userAgent: "UA/1" };
    const { page, close } = await backend.open(spec);

    // The backend received the exact spec the caller built (the neutral seam in/out).
    expect(backend.lastSpec).toBe(spec);

    // The returned page satisfies the engine's structural surfaces enough to drive the
    // shared pipeline: it navigates, reports content, and exposes url/title.
    await page.goto("https://x.test", { waitUntil: "domcontentloaded", timeout: 1000 });
    expect(await page.content()).toBe("<html>opened</html>");
    expect(page.url()).toBe("https://fake.test/");
    expect(await page.title()).toBe("fake");

    // close() is the teardown handle; calling it tears the page/browser down.
    expect(backend.closed).toBe(false);
    await close();
    expect(backend.closed).toBe(true);
  });

  it("executablePath() reflects install state (null when the binary is absent)", () => {
    expect(new FakeBackend("puppeteer", "/x/chrome").executablePath()).toBe("/x/chrome");
    expect(new FakeBackend("puppeteer", null).executablePath()).toBeNull();
  });
});

describe("BrowserBackend contract — openDrivable()/close() round-trip (fake variant)", () => {
  it("openDrivable(spec) records the spec and returns page + rawPage + working close()", async () => {
    const backend = new FakeBackend("playwright", null);
    const spec: OpenPageSpec = { headless: false, stealth: true, userAgent: "UA/1" };
    const { page, rawPage, close } = await backend.openDrivable(spec);

    // The backend received the exact spec the caller built (the neutral seam in/out).
    expect(backend.lastSpec).toBe(spec);

    // The drivable page is the engine's structural surface (so the structural pipeline can
    // use it directly) and `rawPage` is the same underlying object the agent adapter wraps.
    expect(await page.content()).toBe("<html>drivable</html>");
    expect(rawPage).toBe(page);

    // close() is the teardown handle the CALLER owns (drive path doesn't auto-close).
    expect(backend.closed).toBe(false);
    await close();
    expect(backend.closed).toBe(true);
  });
});
