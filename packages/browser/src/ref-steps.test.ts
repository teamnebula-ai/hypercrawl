/**
 * Ref-based steps (HYPERCRAWL_SNAPSHOT, experimental) on a loopback fixture in real
 * Chromium: refs belong to their snapshot (stale_ref), a name matching several elements
 * is ambiguous_target, a press on a hidden, disabled, covered or unreachable element fails
 * with a reason, an irreversible step needs confirm:true, and every step goes through the
 * driver's own pacing decision, caps and friction memory. Skipped without Chromium.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { createActDriver, createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPacer } from "./pacing.js";
import { createRefStepper, type RefStepResult, type RefStepper } from "./ref-steps.js";
import type { PageDriver } from "./types.js";

// Real Chromium: generous per-test time under a loaded full-suite run.
vi.setConfig({ testTimeout: 30_000 });

const MAIN = `<!doctype html><html><head><title>Ref fixture</title><style>
#wrap{position:relative;width:300px;height:40px}#overlay{position:absolute;left:0;top:0;width:300px;height:40px;background:rgba(0,0,0,.1)}
#far{position:fixed;left:-400px;top:10px}
</style></head><body><main><h1>Ref fixture</h1><p>Steps are taken by ref.</p>
<form action="/posted" method="post"><label>Message <input name="msg"></label>
<label>Topic <select name="topic"><option value="a">Alpha</option><option value="b">Beta</option></select></label>
<button type="submit">Post</button></form>
<button type="button" id="add" onclick="document.getElementById('n').textContent=String(+document.getElementById('n').textContent+1)">Add one</button>
<p>Count: <span id="n">0</span></p>
<button type="button" disabled>Remove</button>
<button type="button">Save</button> <button type="button">Save</button>
<div id="wrap"><button type="button" id="under">Under</button><div id="overlay"></div></div>
<button type="button" id="far">Far away</button>
<button type="button" onclick="setTimeout(function(){var p=document.createElement('p');p.textContent='Revealed text';document.body.appendChild(p)},300)">Reveal</button>
<a href="/other">Other page</a> <a href="/challenge">Continue reading</a>
</main></body></html>`;
const WRAPPED = `<!doctype html><html><head><title>Wrapped</title></head><body><main><h1>Wrapped link</h1>
<p style="width:300px;font:16px/20px sans-serif">These words fill the first line until the <a href="/other">link that wraps</a> onto the next line.</p></main></body></html>`;
const SLOW = `<!doctype html><html><head><title>Slow</title></head><body><main><h1>Slow form</h1>
<form action="/slow-posted" method="post"><label>Message <input name="msg"></label><button type="submit">Post</button></form></main></body></html>`;
const SLOW_LINK = `<!doctype html><html><head><title>Slow link</title></head><body><main><h1>Slow link</h1><a href="/late">Late page</a></main></body></html>`;
const CHALLENGE = "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1>" +
  "<p>Checking your browser before accessing the site.</p><div id=\"challenge-form\"></div></body></html>";

let posts = 0;
let server: Server;
let base = "";
let browser: Browser | null = null;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = null;
}
const real = browser ? it : it.skip;

beforeAll(async () => {
  server = createServer((req, res) => {
    const send = (code: number, body: string) => {
      res.writeHead(code, { "content-type": "text/html" });
      res.end(body);
    };
    if (req.method === "POST" && req.url === "/posted") {
      posts += 1;
      res.writeHead(303, { location: "/done" });
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/slow-posted") {
      // The server answers late: the navigation starts well after the click returns.
      posts += 1;
      setTimeout(() => {
        res.writeHead(303, { location: "/done" });
        res.end();
      }, 400);
      return;
    }
    if (req.url === "/wrapped") return send(200, WRAPPED);
    if (req.url === "/slow") return send(200, SLOW);
    if (req.url === "/slow-link") return send(200, SLOW_LINK);
    if (req.url === "/late") return void setTimeout(() => send(200, "<html><head><title>Late</title></head><body><h1>Late page</h1></body></html>"), 400);
    if (req.url === "/done") return send(200, "<html><head><title>Done</title></head><body><h1>Posted</h1><p>Your post is live.</p></body></html>");
    if (req.url === "/other") return send(200, "<html><head><title>Other</title></head><body><h1>Other page</h1></body></html>");
    if (req.url === "/challenge") return send(200, CHALLENGE);
    return send(200, MAIN);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function open(make?: (p: Page) => PageDriver): Promise<{ page: Page; driver: PageDriver; stepper: RefStepper; close: () => Promise<void> }> {
  const ctx = await browser!.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await ctx.newPage();
  await page.goto(`${base}/`);
  const driver = make ? make(page) : createDriver(createPlaywrightDriverPage(page));
  return { page, driver, stepper: createRefStepper(driver), close: () => ctx.close() };
}

async function snap(stepper: RefStepper) {
  const s = await stepper.snapshot();
  if (s.ok !== true) throw new Error(`snapshot failed: ${JSON.stringify(s)}`);
  return s;
}
const refOf = (text: string, role: string, name: string): string => {
  const line = text.split("\n").find((l) => l.trim().startsWith(`${role} "${name}"`));
  const m = line ? /@((?:f\d+)?e\d+)/.exec(line) : null;
  if (!m) throw new Error(`no ${role} "${name}" in\n${text}`);
  return `@${m[1]}`;
};
const ok = (r: RefStepResult) => {
  if (!r.ok) throw new Error(`step failed: ${JSON.stringify(r)}`);
  return r;
};

describe("ref snapshots", () => {
  real("returns compact text with @refs and a snapshotId", async () => {
    const { stepper, close } = await open();
    try {
      const s = await snap(stepper);
      expect(s.snapshotId).toMatch(/^s\w+/);
      expect(s.url).toBe(`${base}/`);
      expect(s.title).toBe("Ref fixture");
      expect(s.text).toContain("# Ref fixture");
      expect(s.text).toMatch(/button "Add one" @e\d+/);
      expect(s.text).toMatch(/button "Remove" \[disabled\] @e\d+/);
      expect(s.refs).toBeGreaterThan(5);
    } finally {
      await close();
    }
  });

  it("is unsupported on a driver without ref targets (no aria snapshots)", async () => {
    const stepper = createRefStepper({ readPage: async () => ({ url: "", title: "", markdown: "", elements: [] }) } as unknown as PageDriver);
    const s = await stepper.snapshot();
    expect(s).toMatchObject({ ok: false, code: "unsupported" });
  });
});

describe("refs belong to their snapshot", () => {
  real("a step returns a new snapshotId; the old one is stale", async () => {
    const { page, stepper, close } = await open();
    try {
      const s = await snap(stepper);
      const add = refOf(s.text, "button", "Add one");
      const r = ok(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: add }));
      expect(await page.textContent("#n")).toBe("1");
      expect(r.snapshotId).not.toBe(s.snapshotId);
      expect(r.urlChanged).toBe(false);
      expect(r.diff.added.join("\n")).toContain("1");
      const again = await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: add });
      expect(again).toMatchObject({ ok: false, code: "stale_ref" });
      expect(await page.textContent("#n")).toBe("1");
      // The same element keeps its ref in the new snapshot.
      ok(await stepper.step({ snapshotId: r.snapshotId, op: "click", ref: add }));
      expect(await page.textContent("#n")).toBe("2");
    } finally {
      await close();
    }
  });

  real("a ref after the page navigated is stale", async () => {
    const { page, stepper, close } = await open();
    try {
      const s = await snap(stepper);
      const add = refOf(s.text, "button", "Add one");
      await page.goto(`${base}/`);
      const r = await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: add });
      expect(r).toMatchObject({ ok: false, code: "stale_ref" });
      if (!r.ok) expect(r.message).toMatch(/navigat/);
      expect(await page.textContent("#n")).toBe("0");
    } finally {
      await close();
    }
  });

  real("a ref whose element was removed is stale", async () => {
    const { page, stepper, close } = await open();
    try {
      const s = await snap(stepper);
      const add = refOf(s.text, "button", "Add one");
      await page.evaluate("document.getElementById('add').remove()");
      expect(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: add })).toMatchObject({ ok: false, code: "stale_ref" });
    } finally {
      await close();
    }
  });

  real("a ref that is not in the snapshot is stale, a bad ref is invalid", async () => {
    const { stepper, close } = await open();
    try {
      const s = await snap(stepper);
      expect(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: "@e99999" })).toMatchObject({ ok: false, code: "stale_ref" });
      expect(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: "button" })).toMatchObject({ ok: false, code: "invalid" });
    } finally {
      await close();
    }
  });
});

describe("targets by role and name", () => {
  real("a name matching two elements is ambiguous_target; a unique one resolves; a missing one is not_found", async () => {
    const { page, stepper, close } = await open();
    try {
      const s = await snap(stepper);
      const amb = await stepper.step({ snapshotId: s.snapshotId, op: "click", role: "button", name: "Save" });
      expect(amb).toMatchObject({ ok: false, code: "ambiguous_target" });
      if (!amb.ok) expect(amb.candidates?.length).toBe(2);
      ok(await stepper.step({ snapshotId: s.snapshotId, op: "click", role: "button", name: "add one" }));
      expect(await page.textContent("#n")).toBe("1");
      const latest = await snap(stepper);
      expect(await stepper.step({ snapshotId: latest.snapshotId, op: "click", role: "button", name: "Nope" })).toMatchObject({ ok: false, code: "not_found" });
    } finally {
      await close();
    }
  });
});

describe("actionability", () => {
  real("disabled, hidden, covered and unreachable targets fail with a reason and press nothing", async () => {
    const { page, stepper, close } = await open();
    try {
      let s = await snap(stepper);
      const step = (name: string) => stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "button", name) });
      expect(await step("Remove")).toMatchObject({ ok: false, code: "not_actionable", reason: "disabled" });
      const covered = await step("Under");
      expect(covered).toMatchObject({ ok: false, code: "not_actionable" });
      if (!covered.ok) expect(covered.reason).toMatch(/covered by div#overlay/);
      const far = await step("Far away");
      expect(far).toMatchObject({ ok: false, code: "not_actionable" });
      if (!far.ok) expect(far.reason).toMatch(/outside the viewport/);
      s = await snap(stepper);
      const add = refOf(s.text, "button", "Add one");
      await page.evaluate("document.getElementById('add').style.visibility = 'hidden'");
      const hidden = await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: add });
      expect(hidden).toMatchObject({ ok: false, code: "not_actionable" });
      if (!hidden.ok) expect(hidden.reason).toMatch(/hidden/);
      expect(await page.textContent("#n")).toBe("0");
    } finally {
      await close();
    }
  });
});

describe("irreversible steps need confirm:true", () => {
  real("clicking a commit control or pressing Enter in its form returns needs_confirmation and submits nothing", async () => {
    const { page, stepper, close } = await open();
    try {
      const before = posts;
      const s = await snap(stepper);
      const post = refOf(s.text, "button", "Post");
      const click = await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: post });
      expect(click).toMatchObject({ ok: false, code: "needs_confirmation", element: { role: "button", name: "Post" } });
      const msg = refOf(s.text, "textbox", "Message");
      const enter = await stepper.step({ snapshotId: s.snapshotId, op: "press", ref: msg, key: "Enter" });
      expect(enter).toMatchObject({ ok: false, code: "needs_confirmation", element: { name: "Post" } });
      expect(posts).toBe(before);
      expect(page.url()).toBe(`${base}/`);

      const filled = ok(await stepper.step({ snapshotId: s.snapshotId, op: "fill", ref: msg, text: "hello there" }));
      expect(await page.inputValue("input[name=msg]")).toBe("hello there");
      const sel = ok(await stepper.step({ snapshotId: filled.snapshotId, op: "select", ref: refOf(s.text, "combobox", "Topic"), value: "b" }));
      expect(await page.inputValue("select")).toBe("b");
      const done = ok(await stepper.step({ snapshotId: sel.snapshotId, op: "click", ref: post, confirm: true }));
      expect(posts).toBe(before + 1);
      expect(done.committed).toBe(true);
      expect(done.urlChanged).toBe(true);
      expect(done.url).toBe(`${base}/done`);
      expect(done.diff.added).toContain("# Posted");
    } finally {
      await close();
    }
  });
});

describe("a step waits for the navigation it starts", () => {
  // The step must return the page it lands on, even when the server answers after the click
  // has returned (a slow POST, a slow link): otherwise it reports the old page as the result.
  // A paced press (a mouse click, as HYPERCRAWL_HUMANIZE=auto gives a commit) does not wait
  // for the navigation it starts, unlike a plain element click.
  const paced = (p: Page) => createActDriver(createPlaywrightDriverPage(p), {
    pacer: createPacer({ seed: "nav-wait", profile: "light", maxDwellMs: 0, sleep: async () => {} }), profile: "light",
  });
  real("a confirmed submit whose server answers late returns the page it lands on", async () => {
    const { page, stepper, close } = await open(paced);
    try {
      await page.goto(`${base}/slow`);
      const s = await snap(stepper);
      const done = ok(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "button", "Post"), confirm: true }));
      expect(done.committed).toBe(true);
      expect(done.urlChanged).toBe(true);
      expect(done.url).toBe(`${base}/done`);
      expect(done.diff.added).toContain("# Posted");
    } finally {
      await close();
    }
  });

  real("a link whose page answers late returns that page", async () => {
    const { page, stepper, close } = await open(paced);
    try {
      await page.goto(`${base}/slow-link`);
      const s = await snap(stepper);
      const r = ok(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "link", "Late page") }));
      expect(r.urlChanged).toBe(true);
      expect(r.url).toBe(`${base}/late`);
      expect(r.diff.added).toContain("# Late page");
    } finally {
      await close();
    }
  });
});

describe("an inline link that wraps onto two lines", () => {
  // Its bounding box spans both lines, so the box centre can fall between the line boxes,
  // on the paragraph: the press must aim at one of the link's own line boxes.
  for (const mode of ["plain", "paced"] as const) {
    real(`is actionable and followed (${mode} press)`, async () => {
      const make = mode === "paced"
        ? (p: Page) => createActDriver(createPlaywrightDriverPage(p), {
          pacer: createPacer({ seed: "wrapped", profile: "light", maxDwellMs: 0, sleep: async () => {} }), profile: "light",
        })
        : undefined;
      const { page, stepper, close } = await open(make);
      try {
        await page.goto(`${base}/wrapped`);
        expect(await page.$eval("a", (a) => a.getClientRects().length)).toBe(2);
        const s = await snap(stepper);
        const r = ok(await stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "link", "link that wraps") }));
        expect(r.url).toBe(`${base}/other`);
      } finally {
        await close();
      }
    });
  }
});

describe("other steps", () => {
  real("scroll, wait for text, navigate", async () => {
    const { stepper, close } = await open();
    try {
      let s = await snap(stepper);
      const sc = ok(await stepper.step({ snapshotId: s.snapshotId, op: "scroll", direction: "down", amount: 200 }));
      const rv = ok(await stepper.step({ snapshotId: sc.snapshotId, op: "click", ref: refOf(s.text, "button", "Reveal") }));
      const w = ok(await stepper.step({ snapshotId: rv.snapshotId, op: "wait", text: "Revealed text" }));
      expect(w.diff.added.join("\n") + (await snap(stepper)).text).toContain("Revealed text");
      s = await snap(stepper);
      const nav = ok(await stepper.step({ snapshotId: s.snapshotId, op: "navigate", url: `${base}/other` }));
      expect(nav.urlChanged).toBe(true);
      expect(nav.diff.added).toContain("# Other page");
      const missing = await stepper.step({ snapshotId: nav.snapshotId, op: "wait", text: "never shown", ms: 300 });
      expect(missing).toMatchObject({ ok: false, code: "failed" });
    } finally {
      await close();
    }
  });
});

describe("pacing, caps and friction go through the driver", () => {
  const pacer = (extra: Partial<Parameters<typeof createPacer>[0]> = {}) =>
    createPacer({ seed: "ref-steps", profile: "light", maxDwellMs: 0, sleep: async () => {}, ...extra });

  real("an account-bound session is paced careful; an anonymous commit is careful; an anonymous click is fast", async () => {
    const bound = await open((p) => createActDriver(createPlaywrightDriverPage(p), { pacer: pacer(), profile: "auto", accountBound: true }));
    try {
      const s = await snap(bound.stepper);
      const r = ok(await bound.stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "button", "Add one") }));
      expect(r.pacing).toMatchObject({ name: "careful", reason: "account-bound page" });
    } finally {
      await bound.close();
    }
    const anon = await open((p) => createActDriver(createPlaywrightDriverPage(p), { pacer: pacer(), profile: "auto" }));
    try {
      const s = await snap(anon.stepper);
      const r = ok(await anon.stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "button", "Add one") }));
      expect(r.pacing).toMatchObject({ name: "fast" });
      const c = ok(await anon.stepper.step({ snapshotId: r.snapshotId, op: "click", ref: refOf(s.text, "button", "Post"), confirm: true }));
      expect(c.pacing).toMatchObject({ name: "careful", reason: "commit action (click)" });
    } finally {
      await anon.close();
    }
  });

  real("the account's daily cap refuses a step with a typed pacing_refused", async () => {
    const limits = { dailyCap: 1, quietHours: null, timeZone: "UTC" };
    const t = await open((p) => createActDriver(createPlaywrightDriverPage(p), { pacer: pacer({ account: "acct", limits }), profile: "auto", account: "acct" }));
    try {
      const s = await snap(t.stepper);
      const add = refOf(s.text, "button", "Add one");
      const first = ok(await t.stepper.step({ snapshotId: s.snapshotId, op: "click", ref: add }));
      const second = await t.stepper.step({ snapshotId: first.snapshotId, op: "click", ref: add });
      expect(second).toMatchObject({ ok: false, code: "pacing_refused", refusal: { reason: "daily_cap" } });
      expect(await t.page.textContent("#n")).toBe("1");
    } finally {
      await t.close();
    }
  });

  real("a step that lands on a challenge records friction, and the next step is paced safe", async () => {
    const t = await open((p) => createActDriver(createPlaywrightDriverPage(p), { pacer: pacer(), profile: "auto" }));
    try {
      const s = await snap(t.stepper);
      const r = ok(await t.stepper.step({ snapshotId: s.snapshotId, op: "click", ref: refOf(s.text, "link", "Continue reading") }));
      expect(r.friction).toBe("challenge");
      expect(t.driver.pacing?.friction("127.0.0.1")).toContain("challenge");
      const sc = ok(await t.stepper.step({ snapshotId: r.snapshotId, op: "scroll", direction: "down" }));
      expect(sc.pacing).toMatchObject({ name: "safe" });
    } finally {
      await t.close();
    }
  });
});
