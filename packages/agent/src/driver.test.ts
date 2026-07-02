import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { createPlaywrightDriver } from "./driver.js";
import type { PageDriver } from "./types.js";

let browser: Browser;
let context: BrowserContext;
let page: Page;
let driver: PageDriver;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  // Use an explicit context so the driver can open additional tabs via
  // context.newPage() (the persistent default context forbids newPage()).
  context = await browser.newContext();
  page = await context.newPage();
}, 60000);

afterAll(async () => {
  await browser.close();
});

async function setContent(html: string): Promise<void> {
  await page.setContent(html, { waitUntil: "domcontentloaded" });
  driver = createPlaywrightDriver(page);
}

describe("createPlaywrightDriver", () => {
  it("readPage builds a snapshot with url, title, markdown and interactive elements with stable refs", async () => {
    await setContent(
      `<html><head><title>My Form</title></head><body>
        <h1>Hello</h1>
        <p>Some descriptive paragraph text.</p>
        <input type="text" aria-label="Email" />
        <button>Submit Order</button>
        <a href="https://example.com/next">Next Page</a>
      </body></html>`,
    );
    const snap = await driver.readPage();

    expect(snap.title).toBe("My Form");
    expect(snap.url).toBe(page.url());
    expect(snap.markdown).toContain("Some descriptive paragraph text");

    // interactive elements present with stable "eN" refs
    expect(snap.elements.length).toBeGreaterThanOrEqual(3);
    for (const el of snap.elements) {
      expect(el.ref).toMatch(/^e\d+$/);
    }
    const refs = snap.elements.map((e) => e.ref);
    expect(new Set(refs).size).toBe(refs.length); // unique

    const button = snap.elements.find((e) => e.name.includes("Submit Order"));
    expect(button).toBeTruthy();
    expect(button!.role).toBe("button");

    const textbox = snap.elements.find((e) => e.name === "Email");
    expect(textbox).toBeTruthy();
    expect(textbox!.role).toBe("textbox");

    const link = snap.elements.find((e) => e.name.includes("Next Page"));
    expect(link).toBeTruthy();
    expect(link!.role).toBe("link");
  });

  it("folds interactive state into the role string (disabled/checked/expanded/collapsed/selected)", async () => {
    await setContent(
      `<html><body>
        <button disabled>Save</button>
        <input type="checkbox" aria-label="Agree" checked />
        <button aria-label="Menu" aria-expanded="true">Open</button>
        <button aria-label="Filters" aria-expanded="false">More</button>
        <div role="tab" aria-selected="true" aria-label="Blue">Blue</div>
      </body></html>`,
    );
    const snap = await driver.readPage();

    const save = snap.elements.find((e) => e.name.includes("Save"))!;
    expect(save).toBeTruthy();
    expect(save.role).toBe("button [disabled]");

    const agree = snap.elements.find((e) => e.name === "Agree")!;
    expect(agree).toBeTruthy();
    expect(agree.role).toBe("checkbox [checked]");

    const menu = snap.elements.find((e) => e.name === "Menu")!;
    expect(menu.role).toBe("button [expanded]");

    const filters = snap.elements.find((e) => e.name === "Filters")!;
    expect(filters.role).toBe("button [collapsed]");

    const tab = snap.elements.find((e) => e.name === "Blue")!;
    expect(tab.role).toBe("tab [selected]");
  });

  it("resolves accessible name from a wrapping <label> ancestor and from aria-describedby", async () => {
    await setContent(
      `<html><body>
        <label>Remember me <input type="checkbox" id="rm" /></label>
        <input type="text" id="card" aria-describedby="hint" />
        <span id="hint">Enter your card number</span>
      </body></html>`,
    );
    const snap = await driver.readPage();

    const remember = snap.elements.find((e) => e.selector === '[data-hc-ref="hc-ref-0"]')!;
    expect(remember).toBeTruthy();
    expect(remember.name).toBe("Remember me");

    const card = snap.elements.find((e) => e.selector === '[data-hc-ref="hc-ref-1"]')!;
    expect(card).toBeTruthy();
    expect(card.name).toBe("Enter your card number");
  });

  it("click resolves a ref to a locator and clicks it (click-by-text/ref)", async () => {
    await setContent(
      `<html><body>
        <button id="b" onclick="document.title='clicked'">Press Me</button>
      </body></html>`,
    );
    const snap = await driver.readPage();
    const btn = snap.elements.find((e) => e.name.includes("Press Me"))!;
    expect(btn).toBeTruthy();

    await driver.click({ ref: btn.ref });
    expect(await page.title()).toBe("clicked");
  });

  it("type resolves a ref and fills the field (and can submit)", async () => {
    await setContent(
      `<html><body>
        <form onsubmit="document.title='submitted';return false;">
          <input type="text" aria-label="Query" id="q" />
        </form>
      </body></html>`,
    );
    const snap = await driver.readPage();
    const field = snap.elements.find((e) => e.name === "Query")!;
    expect(field).toBeTruthy();

    await driver.type({ ref: field.ref, text: "hello world", submit: true });
    expect(await page.inputValue("#q")).toBe("hello world");
    expect(await page.title()).toBe("submitted");
  });

  it("falls back to x/y mouse coordinates when no ref/selector is given", async () => {
    await setContent(
      `<html><body style="margin:0">
        <div id="target"
             style="position:absolute;left:100px;top:100px;width:80px;height:40px;background:#ccc"
             onclick="document.title='xy-clicked'">hit me</div>
      </body></html>`,
    );
    // center of the box ~ (140, 120)
    await driver.click({ x: 140, y: 120 });
    expect(await page.title()).toBe("xy-clicked");
  });

  it("screenshot returns a base64 PNG with no data: prefix", async () => {
    await setContent(`<html><body><h1>shot</h1></body></html>`);
    const b64 = await driver.screenshot();
    expect(typeof b64).toBe("string");
    expect(b64.length).toBeGreaterThan(0);
    expect(b64.startsWith("data:")).toBe(false);
    // PNG magic bytes encode to this base64 prefix
    expect(b64.startsWith("iVBORw0KGgo")).toBe(true);
  });

  it("currentUrl returns page.url()", async () => {
    await setContent(`<html><body>x</body></html>`);
    expect(driver.currentUrl()).toBe(page.url());
  });

  it("solveCaptcha reports 'not configured' when no solver key is set", async () => {
    const prev = process.env.HYPERCRAWL_CAPTCHA_API_KEY;
    delete process.env.HYPERCRAWL_CAPTCHA_API_KEY;
    try {
      await setContent(`<html><body><div class="g-recaptcha" data-sitekey="x"></div></body></html>`);
      const r = await driver.solveCaptcha();
      expect(r.text).toContain("not configured");
    } finally {
      if (prev !== undefined) process.env.HYPERCRAWL_CAPTCHA_API_KEY = prev;
    }
  });

  it("solveCaptcha reports 'no solvable captcha' on a page without one (key set, no spend)", async () => {
    const prev = process.env.HYPERCRAWL_CAPTCHA_API_KEY;
    process.env.HYPERCRAWL_CAPTCHA_API_KEY = "CAP-test-dummy";
    try {
      await setContent(`<html><body><h1>no captcha here</h1></body></html>`);
      const r = await driver.solveCaptcha();
      expect(r.text).toContain("no solvable captcha");
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_CAPTCHA_API_KEY;
      else process.env.HYPERCRAWL_CAPTCHA_API_KEY = prev;
    }
  });

  it("openTab opens a second page, makes it active, and switchTab moves between tabs", async () => {
    // Start a fresh driver bound to the original page.
    await page.setContent(
      `<html><head><title>Tab Zero</title></head><body>
        <h1>page zero</h1>
        <button id="z" onclick="document.title='zero-clicked'">Zero Button</button>
      </body></html>`,
      { waitUntil: "domcontentloaded" },
    );
    driver = createPlaywrightDriver(page);
    expect(driver.currentUrl()).toBe(page.url());

    // Open a second tab navigated to a data URL we control.
    const secondUrl =
      "data:text/html," +
      encodeURIComponent(
        `<html><head><title>Tab One</title></head><body>
          <h1>page one</h1>
          <button id="o" onclick="document.title='one-clicked'">One Button</button>
        </body></html>`,
      );
    const openRes = await driver.openTab({ url: secondUrl });
    expect(openRes.text).toBeDefined();

    // The active tab is now the second tab; readPage reflects its content.
    const snapOne = await driver.readPage();
    expect(snapOne.title).toBe("Tab One");
    expect(snapOne.markdown).toContain("page one");

    // Acting on the active (second) tab works: click its button.
    const oneBtn = snapOne.elements.find((e) => e.name.includes("One Button"))!;
    expect(oneBtn).toBeTruthy();
    await driver.click({ ref: oneBtn.ref });

    // Switch back to the first tab (index 0) and confirm it is active.
    await driver.switchTab({ index: 0 });
    const snapZero = await driver.readPage();
    expect(snapZero.title).toBe("Tab Zero");
    expect(snapZero.markdown).toContain("page zero");

    // Acting on the now-active first tab works: click its button.
    const zeroBtn = snapZero.elements.find((e) => e.name.includes("Zero Button"))!;
    expect(zeroBtn).toBeTruthy();
    await driver.click({ ref: zeroBtn.ref });
    expect(driver.currentUrl()).toBe(page.url());

    // Switch forward to the second tab (index 1) and confirm it is active again.
    // Its title was mutated to "one-clicked" by the earlier click, so assert on
    // its (stable) content rather than the title.
    await driver.switchTab({ index: 1 });
    const snapOneAgain = await driver.readPage();
    expect(snapOneAgain.markdown).toContain("page one");
    expect(snapOneAgain.title).toBe("one-clicked");
  });
});
