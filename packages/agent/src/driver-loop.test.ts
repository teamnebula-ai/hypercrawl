/**
 * @hypercrawl/agent — createDriver loop test (backend-agnostic, over a fake DriverPage).
 *
 * `createDriver(driverPage)` holds the ENTIRE shared loop logic — the part identical on
 * every backend: the read_page ref snapshot (one `evaluate` round trip), resolve->x/y
 * fallback for click/type, scroll/key mapping, tab open/switch/close tracking, navigate
 * (+ challenge wait), and screenshot base64-encoding. This suite drives that loop over a
 * single FAKE `DriverPage` (no Playwright, no Puppeteer, no browser), proving the loop is
 * truly backend-neutral: anything that satisfies `DriverPage` drives the agent.
 *
 * The two REAL adapters are covered separately (driver-adapters.test.ts via fakes, the live
 * Playwright path via driver.test.ts, the live Puppeteer path via the gated smoke). Here the
 * fake DriverPage lets us assert the loop's OWN decisions — ref-first then x/y, tab bookkeeping,
 * refs invalidation on tab change — without any runtime-specific surface in the way.
 */

import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDriver } from "./driver.js";
import type { DriverHandle, DriverPage } from "@hypercrawl/core";

/** A resolved-handle fake recording the actions the loop invokes on it. */
function fakeHandle(): DriverHandle & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    click: vi.fn(async () => {
      calls.push("click");
    }),
    fill: vi.fn(async (t: string) => {
      calls.push(`fill:${t}`);
    }),
    type: vi.fn(async (t: string) => {
      calls.push(`type:${t}`);
    }),
    pressEnter: vi.fn(async () => {
      calls.push("pressEnter");
    }),
    setInputFiles: vi.fn(async (paths: string[]) => {
      calls.push(`setInputFiles:${paths.join(",")}`);
    }),
  };
}

/**
 * A fake DriverPage. `evaluate` returns a scripted element snapshot (the shape the loop's
 * in-page read_page script produces: {role,name,selector,x,y}), so readPage() yields refs
 * without a real DOM. `resolve` returns a handle ONLY when a targeting field is present and
 * (for refs) the ref is in the passed map — mirroring the real adapters' contract so the
 * loop's ref-first / x/y-fallback branch is exercised faithfully. Tab state (newTab/isClosed)
 * is fakeable so tab tracking is testable.
 */
function fakeDriverPage(opts: {
  url?: string;
  title?: string;
  content?: string;
  snapshot?: Array<{ role: string; name: string; selector: string; x: number; y: number }>;
  resolvable?: boolean; // whether resolve() returns a handle for ref/selector/text targets
} = {}): DriverPage & {
  handle: DriverHandle & { calls: string[] };
  resolveCalls: Array<{ p: unknown; refs: Map<string, { selector: string }> }>;
  mouse: string[];
  keyboard: string[];
  gotos: Array<{ url: string; waitUntil: string }>;
  closed: { value: boolean };
} {
  const handle = fakeHandle();
  const resolveCalls: Array<{ p: unknown; refs: Map<string, { selector: string }> }> = [];
  const mouse: string[] = [];
  const keyboard: string[] = [];
  const gotos: Array<{ url: string; waitUntil: string }> = [];
  const closed = { value: false };
  let currentUrl = opts.url ?? "https://fake.test/";
  const snapshot =
    opts.snapshot ??
    [
      { role: "button", name: "Submit", selector: '[data-hc-ref="hc-ref-0"]', x: 10, y: 20 },
      { role: "textbox", name: "Email", selector: '[data-hc-ref="hc-ref-1"]', x: 30, y: 40 },
    ];
  const dp: DriverPage = {
    url: () => currentUrl,
    title: async () => opts.title ?? "Fake Title",
    // Carry an <h1> so the loop's post-navigate challenge wait (looksBlocked heuristic)
    // treats this as a real page and returns on the first content() read — no 20s poll.
    content: async () => opts.content ?? "<html><body><h1>Fake Page</h1><p>hi</p></body></html>",
    goto: async (url, o) => {
      gotos.push({ url, waitUntil: o.waitUntil });
      currentUrl = url;
    },
    // The loop calls evaluate for the read_page snapshot (returns elements). The challenge
    // wait after navigate reads content() (NOT evaluate); content() carries an <h1> so
    // looksBlocked() is false and the challenge poll returns on the first read (no 20s wait).
    evaluate: (async (_fn: unknown, _arg: unknown) => snapshot) as DriverPage["evaluate"],
    resolve: async (p, refs) => {
      resolveCalls.push({ p, refs });
      // Mirror the adapter contract: a handle iff a targeting field is present (and, for
      // ref, the ref is mapped). x/y-only -> null so the loop hits its mouse fallback.
      const wantsTarget =
        (p.ref !== undefined && refs.has(p.ref)) ||
        p.selector !== undefined ||
        p.text !== undefined;
      if (!wantsTarget) return null;
      return (opts.resolvable ?? true) ? handle : null;
    },
    // The DOM driver only ever calls mouseClick with two args (left button); record
    // exactly as before so existing assertions (`click:140,120`) are unchanged. The
    // optional button param is accepted to satisfy the (Batch 3) DriverPage signature.
    mouseClick: async (x, y, button) => {
      mouse.push(button && button !== "left" ? `click:${x},${y}:${button}` : `click:${x},${y}`);
    },
    // Batch 3 motion primitives — present so the fake satisfies the DriverPage
    // interface and any future vision-loop test over this fake can record them.
    mouseMove: async (x, y) => {
      mouse.push(`move:${x},${y}`);
    },
    mouseDoubleClick: async (x, y) => {
      mouse.push(`dblclick:${x},${y}`);
    },
    mouseDrag: async (from, to) => {
      mouse.push(`drag:${from.x},${from.y}->${to.x},${to.y}`);
    },
    mouseWheel: async (dx, dy) => {
      mouse.push(`wheel:${dx},${dy}`);
    },
    keyboardType: async (t) => {
      keyboard.push(`type:${t}`);
    },
    keyboardPress: async (k) => {
      keyboard.push(`press:${k}`);
    },
    newTab: async () => {
      // A fresh fake page for the new tab; navigating it updates ITS url.
      return fakeDriverPage({ url: "about:blank" });
    },
    bringToFront: async () => undefined,
    isClosed: () => closed.value,
    screenshotPng: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
  };
  return Object.assign(dp, { handle, resolveCalls, mouse, keyboard, gotos, closed });
}

describe("createDriver — shared loop over a fake DriverPage (backend-agnostic)", () => {
  it("readPage builds a snapshot (url/title/markdown/refs) via one evaluate round trip", async () => {
    const page = fakeDriverPage({
      title: "Snap",
      content: "<html><body><p>some text here</p></body></html>",
    });
    const driver = createDriver(page);
    const snap = await driver.readPage();

    expect(snap.title).toBe("Snap");
    expect(snap.url).toBe("https://fake.test/");
    expect(snap.markdown).toContain("some text here");
    expect(snap.elements.length).toBe(2);
    // refs are eN, unique, with the role/name/selector the snapshot carried.
    expect(snap.elements[0]!.ref).toBe("e1");
    expect(snap.elements[1]!.ref).toBe("e2");
    expect(snap.elements[0]!.role).toBe("button");
    expect(snap.elements[0]!.name).toBe("Submit");
    expect(snap.elements[0]!.selector).toBe('[data-hc-ref="hc-ref-0"]');
  });

  it("click resolves a ref->handle first; passes the snapshot's selector map to resolve", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    await driver.readPage(); // populates refs e1/e2

    const r = await driver.click({ ref: "e1" });
    expect(r.text).toBe("clicked");
    expect(page.handle.calls).toContain("click");
    // resolve was handed the selector map built from the snapshot (e1 -> its selector).
    const last = page.resolveCalls[page.resolveCalls.length - 1]!;
    expect(last.refs.get("e1")).toEqual({ selector: '[data-hc-ref="hc-ref-0"]' });
  });

  it("click falls back to x/y mouse when resolve returns null (no targeting fields)", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    const r = await driver.click({ x: 140, y: 120 });
    expect(r.text).toBe("clicked at (140, 120)");
    expect(page.mouse).toContain("click:140,120");
    expect(page.handle.calls).not.toContain("click");
  });

  it("click throws when there is neither a resolvable target nor x/y", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    await expect(driver.click({})).rejects.toThrow(/no resolvable target/);
  });

  it("type: clear=true uses handle.fill; clear=false uses handle.type; submit presses Enter", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    await driver.readPage();

    await driver.type({ ref: "e2", text: "hello", submit: true });
    expect(page.handle.calls).toEqual(["fill:hello", "pressEnter"]);

    page.handle.calls.length = 0;
    await driver.type({ ref: "e2", text: "world", clear: false });
    expect(page.handle.calls).toEqual(["type:world"]);
  });

  it("type x/y fallback (resolve yields null): clicks, select-all, keyboard types, Enter on submit", async () => {
    // resolvable:false forces resolve() to return null even though TypeParams carries `text`,
    // so the loop takes its genuine x/y mouse fallback branch (click -> select-all -> type ->
    // Enter). With a real adapter `text` would resolve to a handle; this isolates the x/y path.
    const page = fakeDriverPage({ resolvable: false });
    const driver = createDriver(page);
    await driver.type({ x: 5, y: 6, text: "qq", submit: true });
    expect(page.mouse).toContain("click:5,6");
    expect(page.keyboard).toEqual(["press:Control+A", "type:qq", "press:Enter"]);
  });

  it("type with a resolvable target uses the handle (fill), not the x/y mouse fallback", async () => {
    // The real adapter contract: a present targeting field (here `text`, the value to type,
    // which the adapters' resolve also reads) resolves to a handle, so the loop fills via the
    // handle and never touches the mouse — matching today's Playwright/Puppeteer behavior.
    const page = fakeDriverPage({ resolvable: true });
    const driver = createDriver(page);
    await driver.type({ x: 5, y: 6, text: "qq" });
    expect(page.handle.calls).toEqual(["fill:qq"]);
    expect(page.mouse).not.toContain("click:5,6");
  });

  it("scroll maps direction+amount to a mouseWheel delta", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    await driver.scroll({ direction: "down", amount: 250 });
    expect(page.mouse).toContain("wheel:0,250");
    await driver.scroll({ direction: "up" }); // default amount 600
    expect(page.mouse).toContain("wheel:0,-600");
  });

  it("key presses a single key via keyboardPress", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    await driver.key({ key: "Escape" });
    expect(page.keyboard).toContain("press:Escape");
  });

  it("navigate gotos with the requested waitUntil and reports the new url", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    const r = await driver.navigate({ url: "https://dest.test/", waitUntil: "networkidle" });
    expect(page.gotos).toEqual([{ url: "https://dest.test/", waitUntil: "networkidle" }]);
    expect(r.text).toContain("https://dest.test/");
    // default waitUntil when omitted is domcontentloaded
    await driver.navigate({ url: "https://b.test/" });
    expect(page.gotos[page.gotos.length - 1]!.waitUntil).toBe("domcontentloaded");
  });

  it("screenshot returns a base64 PNG (no data: prefix) from screenshotPng bytes", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    const b64 = await driver.screenshot();
    expect(b64.startsWith("data:")).toBe(false);
    expect(b64.startsWith("iVBORw")).toBe(true);
  });

  it("openTab makes the new tab active, navigates it, and switchTab moves back and forth", async () => {
    const page = fakeDriverPage({ url: "https://zero.test/" });
    const driver = createDriver(page);
    expect(driver.currentUrl()).toBe("https://zero.test/");

    const opened = await driver.openTab({ url: "https://one.test/", waitUntil: "load" });
    expect(opened.text).toMatch(/opened tab 1/);
    // Active tab is now the new tab, navigated to one.test.
    expect(driver.currentUrl()).toBe("https://one.test/");

    // Switch back to tab 0 (original) and confirm.
    const back = await driver.switchTab({ index: 0 });
    expect(back.text).toMatch(/switched to tab 0/);
    expect(driver.currentUrl()).toBe("https://zero.test/");

    // Forward to tab 1.
    await driver.switchTab({ index: 1 });
    expect(driver.currentUrl()).toBe("https://one.test/");
  });

  it("switchTab rejects an out-of-range index", async () => {
    const page = fakeDriverPage();
    const driver = createDriver(page);
    await expect(driver.switchTab({ index: 5 })).rejects.toThrow(/out of range/);
  });

  it("switchTab resyncs when a tab closed itself, then drops it from the index", async () => {
    const page = fakeDriverPage({ url: "https://zero.test/" });
    const driver = createDriver(page);
    // Open a second tab so there are two.
    await driver.openTab({ url: "https://one.test/" });
    // The original (tab 0) closes itself out from under the driver.
    page.closed.value = true;
    // switchTab calls syncClosed first; tab 0 is pruned, so index 0 now resolves to the
    // surviving tab (was index 1). Switching to 0 must not throw and must be the survivor.
    const r = await driver.switchTab({ index: 0 });
    expect(r.text).toMatch(/switched to tab 0/);
    expect(driver.currentUrl()).toBe("https://one.test/");
  });

  it("currentUrl reflects the active page url", async () => {
    const page = fakeDriverPage({ url: "https://cur.test/" });
    const driver = createDriver(page);
    expect(driver.currentUrl()).toBe("https://cur.test/");
  });

  it("solveCaptcha reports 'not configured' when no solver key is set", async () => {
    const prev = process.env.HYPERCRAWL_CAPTCHA_API_KEY;
    delete process.env.HYPERCRAWL_CAPTCHA_API_KEY;
    try {
      const page = fakeDriverPage();
      const driver = createDriver(page);
      const r = await driver.solveCaptcha();
      expect(r.text).toContain("not configured");
    } finally {
      if (prev !== undefined) process.env.HYPERCRAWL_CAPTCHA_API_KEY = prev;
    }
  });

  it("upload refuses every path when no upload root is configured", async () => {
    // The guard runs before the element is resolved, so a disabled deployment
    // never touches the page and never reveals whether the file exists.
    const page = fakeDriverPage({ title: "T", content: "<html></html>" });
    const driver = createDriver(page);
    const prev = process.env.HYPERCRAWL_UPLOAD_ROOT;
    delete process.env.HYPERCRAWL_UPLOAD_ROOT;
    try {
      const r = await driver.upload({ selector: "#f", paths: ["/etc/passwd"] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("uploading is disabled");
    } finally {
      if (prev !== undefined) process.env.HYPERCRAWL_UPLOAD_ROOT = prev;
    }
  });

  it("upload attaches the files once the path passes the guard", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "hc-drv-upload-")));
    const file = join(base, "photo.jpg");
    writeFileSync(file, "jpg");
    const page = fakeDriverPage({ title: "T", content: "<html></html>" });
    const driver = createDriver(page);
    const prev = process.env.HYPERCRAWL_UPLOAD_ROOT;
    process.env.HYPERCRAWL_UPLOAD_ROOT = base;
    try {
      const r = await driver.upload({ selector: "#f", paths: [file] });
      expect(r.ok).toBe(true);
      expect(page.handle.calls).toContain(`setInputFiles:${file}`);
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_UPLOAD_ROOT;
      else process.env.HYPERCRAWL_UPLOAD_ROOT = prev;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
