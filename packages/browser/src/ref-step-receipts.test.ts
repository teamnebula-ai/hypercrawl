/**
 * Receipts for confirmed ref-step commits (HYPERCRAWL_SNAPSHOT, Phase 8 C6): a confirmed
 * commit claims a receipt before it presses and settles it after, through the stepper's
 * commitGuard (the server backs it with the action-script receipts store). A repeat of the
 * same commit (same idempotencyKey, or, without one, the same page, control and field
 * values in this stepper) is refused as duplicate_commit and nothing is pressed. A press
 * that never happened (pacing refused, not actionable) releases its claim.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import { createActDriver, createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPacer } from "./pacing.js";
import { createRefStepper, type CommitGuard, type RefStepResult, type RefStepper } from "./ref-steps.js";

vi.setConfig({ testTimeout: 60_000 });

const FORM = `<!doctype html><html><head><title>Compose</title></head><body><main><h1>Compose</h1>
<form action="/sent" method="post"><label>Message <input name="m"></label><button type="submit">Send</button></form>
</main></body></html>`;

let sent: string[] = [];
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
    if (req.method === "POST" && req.url === "/sent") {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        sent.push(new URLSearchParams(body).get("m") ?? "");
        res.writeHead(303, { location: "/done" });
        res.end();
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/done" ? "<html><head><title>Sent</title></head><body><h1>Sent</h1></body></html>" : FORM);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server.close(() => r()));
});

/** An in-memory guard with the receipts store's semantics: claim once, settle, release. */
function memoryGuard() {
  const records = new Map<string, { status: string; result?: unknown }>();
  const calls: string[] = [];
  const guard: CommitGuard = {
    async claim(c) {
      calls.push(`claim ${c.derived ? "derived" : c.key}`);
      const r = records.get(c.key);
      if (r) return { claimed: false, status: r.status, ...(r.result !== undefined ? { result: r.result } : {}) };
      records.set(c.key, { status: "pending" });
      return { claimed: true };
    },
    async settle(c, status, result) {
      calls.push(`settle ${status}`);
      records.set(c.key, { status, result });
    },
    async release(c) {
      calls.push("release");
      if (records.get(c.key)?.status === "pending") records.delete(c.key);
    },
  };
  return { guard, records, calls };
}

const ok = (r: RefStepResult) => {
  if (!r.ok) throw new Error(`step failed: ${JSON.stringify(r)}`);
  return r;
};
const refOf = (text: string, role: string, name: string): string => {
  const m = new RegExp(`${role} "${name}"[^@\\n]*(@(?:f\\d+)?e\\d+)`).exec(text);
  if (!m) throw new Error(`no ${role} "${name}" in\n${text}`);
  return m[1]!;
};

/** Load the form, fill it, and click Send with confirm:true (and the key, if any). */
async function sendOnce(stepper: RefStepper, page: import("playwright").Page, text: string, idempotencyKey?: string): Promise<RefStepResult> {
  await page.goto(`${base}/`);
  const s = await stepper.snapshot();
  if (!s.ok) throw new Error(JSON.stringify(s));
  const filled = ok(await stepper.step({ snapshotId: s.snapshotId, op: "fill", ref: refOf(s.text, "textbox", "Message"), text }));
  return stepper.step({ snapshotId: filled.snapshotId, op: "click", ref: refOf(s.text, "button", "Send"), confirm: true, ...(idempotencyKey ? { idempotencyKey } : {}) });
}

describe("receipts for confirmed ref-step commits", () => {
  real("a repeated confirmed commit with the same idempotencyKey does not post twice", async () => {
    sent = [];
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      const g = memoryGuard();
      const stepper = createRefStepper(createDriver(createPlaywrightDriverPage(page)), { commitGuard: g.guard });
      const first = ok(await sendOnce(stepper, page, "hello", "k-1"));
      expect(first).toMatchObject({ committed: true, url: `${base}/done`, receipt: { key: "k-1", status: "succeeded" } });
      expect(sent).toEqual(["hello"]);
      // The same key again, even for different text: refused, nothing pressed.
      const again = await sendOnce(stepper, page, "hello again", "k-1");
      expect(again).toMatchObject({ ok: false, code: "duplicate_commit", receipt: { key: "k-1", status: "succeeded" } });
      expect(sent).toEqual(["hello"]);
      expect(page.url()).toBe(`${base}/`);
      // A new key commits.
      ok(await sendOnce(stepper, page, "hello again", "k-2"));
      expect(sent).toEqual(["hello", "hello again"]);
    } finally {
      await ctx.close();
    }
  });

  real("without a key, the same page, control and field values commit once per stepper", async () => {
    sent = [];
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      const g = memoryGuard();
      const driver = createDriver(createPlaywrightDriverPage(page));
      const stepper = createRefStepper(driver, { commitGuard: g.guard });
      ok(await sendOnce(stepper, page, "same words"));
      const repeat = await sendOnce(stepper, page, "same words");
      expect(repeat).toMatchObject({ ok: false, code: "duplicate_commit" });
      if (!repeat.ok) expect(repeat.receipt?.key).toMatch(/^derived:/);
      expect(sent).toEqual(["same words"]);
      // Different field values are a different commit.
      ok(await sendOnce(stepper, page, "other words"));
      expect(sent).toEqual(["same words", "other words"]);
      // Another stepper (another session) derives its own keys.
      const other = createRefStepper(driver, { commitGuard: g.guard });
      ok(await sendOnce(other, page, "same words"));
      expect(sent).toEqual(["same words", "other words", "same words"]);
    } finally {
      await ctx.close();
    }
  });

  real("a commit refused before it pressed (pacing) releases its claim, so a retry commits", async () => {
    sent = [];
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      const g = memoryGuard();
      const limits = { dailyCap: 1, quietHours: null, timeZone: "UTC" };
      const pacer = createPacer({ seed: "receipts", profile: "light", maxDwellMs: 0, sleep: async () => {}, account: "acct", limits });
      const driver = createActDriver(createPlaywrightDriverPage(page), { pacer, profile: "auto", account: "acct" });
      const stepper = createRefStepper(driver, { commitGuard: g.guard });
      // The fill uses the account's one action for the day, so the confirmed click is refused.
      const refused = await sendOnce(stepper, page, "capped", "k-cap");
      expect(refused).toMatchObject({ ok: false, code: "pacing_refused" });
      expect(sent).toEqual([]);
      expect(g.calls).toEqual(["claim k-cap", "release"]);
      expect(g.records.has("k-cap")).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  real("a step that commits nothing never touches the guard", async () => {
    const ctx = await browser!.newContext();
    try {
      const page = await ctx.newPage();
      await page.goto(`${base}/`);
      const g = memoryGuard();
      const stepper = createRefStepper(createDriver(createPlaywrightDriverPage(page)), { commitGuard: g.guard });
      const s = await stepper.snapshot();
      if (!s.ok) throw new Error(JSON.stringify(s));
      ok(await stepper.step({ snapshotId: s.snapshotId, op: "fill", ref: refOf(s.text, "textbox", "Message"), text: "x", idempotencyKey: "k-fill" }));
      const unconfirmed = await stepper.step({ snapshotId: (await stepper.snapshot() as { snapshotId: string }).snapshotId, op: "click", ref: refOf(s.text, "button", "Send") });
      expect(unconfirmed).toMatchObject({ ok: false, code: "needs_confirmation" });
      expect(g.calls).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
