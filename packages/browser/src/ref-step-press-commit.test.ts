/**
 * A ref-step `press` aimed at a commit control (HYPERCRAWL_SNAPSHOT, Phase 8 W3 review fix).
 * Enter or Space on a focused button activates it, so a press by ref or by role+name on a
 * commit control is the same as a click on it: it needs confirm:true, a confirmed press
 * claims a receipt and commits once, and a repeat is refused as duplicate_commit. The same
 * holds for Space with no target when focus is on a form's submit control.
 *
 * Loopback only: each control's activation is counted by a local server.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createRefStepper, type CommitGuard, type RefStepResult, type RefStepper } from "./ref-steps.js";

vi.setConfig({ testTimeout: 60_000 });

const PAGE = `<!doctype html><html><head><title>Account</title></head><body><main><h1>Account</h1>
<button type="button" onclick="fetch('/hit/delete',{method:'POST'})">Delete account</button>
<form action="/hit/order" method="post"><label>Note <input name="note"></label><button type="submit">Place order</button></form>
<button type="button" onclick="fetch('/hit/menu',{method:'POST'})">Open menu</button>
</main></body></html>`;

const hits: Record<string, number> = {};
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
    const m = /^\/hit\/([a-z]+)/.exec(req.url ?? "");
    if (req.method === "POST" && m) {
      req.resume();
      req.on("end", () => {
        hits[m[1]!] = (hits[m[1]!] ?? 0) + 1;
        if (m[1] === "order") {
          res.writeHead(303, { location: "/done" });
          res.end();
        } else {
          res.end("ok");
        }
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/done" ? "<html><head><title>Done</title></head><body><h1>Done</h1></body></html>" : PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server.close(() => r()));
});

function memoryGuard(): CommitGuard {
  const records = new Map<string, { status: string; result?: unknown }>();
  return {
    async claim(c) {
      const r = records.get(c.key);
      if (r) return { claimed: false, status: r.status, ...(r.result !== undefined ? { result: r.result } : {}) };
      records.set(c.key, { status: "pending" });
      return { claimed: true };
    },
    async settle(c, status, result) {
      records.set(c.key, { status, result });
    },
    async release(c) {
      if (records.get(c.key)?.status === "pending") records.delete(c.key);
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reset = () => {
  for (const k of Object.keys(hits)) delete hits[k];
};

async function fresh(page: Page): Promise<{ stepper: RefStepper; snapshotId: string; text: string }> {
  const stepper = createRefStepper(createDriver(createPlaywrightDriverPage(page)), { commitGuard: memoryGuard() });
  await page.goto(`${base}/`);
  const s = await stepper.snapshot();
  if (!s.ok) throw new Error(JSON.stringify(s));
  return { stepper, snapshotId: s.snapshotId, text: s.text };
}

async function reload(stepper: RefStepper, page: Page): Promise<string> {
  await page.goto(`${base}/`);
  const s = await stepper.snapshot();
  if (!s.ok) throw new Error(JSON.stringify(s));
  return s.snapshotId;
}

const refOf = (text: string, role: string, name: string): string => {
  const m = new RegExp(`${role} "${name}"[^@\\n]*(@(?:f\\d+)?e\\d+)`).exec(text);
  if (!m) throw new Error(`no ${role} "${name}" in\n${text}`);
  return m[1]!;
};

function expectNeedsConfirmation(r: RefStepResult, name: string) {
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.code).toBe("needs_confirmation");
    expect(r.element).toMatchObject({ role: "button", name });
  }
}

describe("press on a commit control", () => {
  for (const key of ["Enter", "NumpadEnter", "Space", " "]) {
    real(`press ${JSON.stringify(key)} on a type=button commit outside a form needs confirm, then commits once`, async () => {
      reset();
      const ctx = await browser!.newContext();
      try {
        const page = await ctx.newPage();
        const { stepper, snapshotId } = await fresh(page);
        const unconfirmed = await stepper.step({ snapshotId, op: "press", role: "button", name: "Delete account", key });
        expectNeedsConfirmation(unconfirmed, "Delete account");
        await sleep(300);
        expect(hits.delete ?? 0).toBe(0);

        const s2 = await reload(stepper, page);
        const done = await stepper.step({ snapshotId: s2, op: "press", role: "button", name: "Delete account", key, confirm: true });
        expect(done).toMatchObject({ ok: true, committed: true, receipt: { status: "succeeded" } });
        await sleep(300);
        expect(hits.delete).toBe(1);

        const s3 = await reload(stepper, page);
        const again = await stepper.step({ snapshotId: s3, op: "press", role: "button", name: "Delete account", key, confirm: true });
        expect(again).toMatchObject({ ok: false, code: "duplicate_commit" });
        await sleep(300);
        expect(hits.delete).toBe(1);
      } finally {
        await ctx.close();
      }
    });
  }

  for (const key of ["Enter", "Space"]) {
    real(`press ${key} by ref on a form's submit control needs confirm, then submits once`, async () => {
      reset();
      const ctx = await browser!.newContext();
      try {
        const page = await ctx.newPage();
        const { stepper, snapshotId, text } = await fresh(page);
        const ref = refOf(text, "button", "Place order");
        const unconfirmed = await stepper.step({ snapshotId, op: "press", ref, key });
        expectNeedsConfirmation(unconfirmed, "Place order");
        await sleep(300);
        expect(hits.order ?? 0).toBe(0);
        expect(page.url()).toBe(`${base}/`);

        const s2 = await stepper.snapshot();
        if (!s2.ok) throw new Error(JSON.stringify(s2));
        const done = await stepper.step({ snapshotId: s2.snapshotId, op: "press", ref: refOf(s2.text, "button", "Place order"), key, confirm: true });
        expect(done).toMatchObject({ ok: true, committed: true, url: `${base}/done`, receipt: { status: "succeeded" } });
        expect(hits.order).toBe(1);

        await page.goto(`${base}/`);
        const s3 = await stepper.snapshot();
        if (!s3.ok) throw new Error(JSON.stringify(s3));
        const again = await stepper.step({ snapshotId: s3.snapshotId, op: "press", ref: refOf(s3.text, "button", "Place order"), key, confirm: true });
        expect(again).toMatchObject({ ok: false, code: "duplicate_commit" });
        await sleep(300);
        expect(hits.order).toBe(1);
        expect(page.url()).toBe(`${base}/`);
      } finally {
        await ctx.close();
      }
    });
  }

  real("Space with no target while focus is on a form's submit control needs confirm", async () => {
    reset();
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      const { stepper, snapshotId } = await fresh(page);
      await page.focus("button[type=submit]");
      const r = await stepper.step({ snapshotId, op: "press", key: "Space" });
      expectNeedsConfirmation(r, "Place order");
      await sleep(300);
      expect(hits.order ?? 0).toBe(0);
      expect(page.url()).toBe(`${base}/`);
    } finally {
      await ctx.close();
    }
  });

  real("Space typed into a text field in a form is not a commit", async () => {
    reset();
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      const { stepper, snapshotId, text } = await fresh(page);
      const r = await stepper.step({ snapshotId, op: "press", ref: refOf(text, "textbox", "Note"), key: "Space" });
      expect(r.ok).toBe(true);
      expect(hits.order ?? 0).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  real("press on a button that is not a commit control is not asked to confirm", async () => {
    reset();
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      const { stepper, snapshotId } = await fresh(page);
      const r = await stepper.step({ snapshotId, op: "press", role: "button", name: "Open menu", key: "Enter" });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.committed).toBeUndefined();
      await sleep(300);
      expect(hits.menu).toBe(1);
    } finally {
      await ctx.close();
    }
  });
});
