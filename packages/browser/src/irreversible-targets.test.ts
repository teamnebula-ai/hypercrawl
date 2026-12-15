/**
 * The ref-step irreversible-target check (HYPERCRAWL_SNAPSHOT) on a labelled fixture of 40
 * controls (Phase 8 C6): openers and links such as "Start a post", "View post" or "Write a
 * comment" are not commits; a form's submit control is, and so is a button whose name is a
 * commit verb (Post, Send, Publish, Submit, Reply, Pay, Delete ...).
 *
 * Bar: zero missed commits (a commit pressed without confirm:true), and false confirmations
 * (an opener that asked for confirm:true) at most 10% of the openers. Each control is clicked
 * by ref without confirm in real Chromium on a loopback page; nothing on the page acts.
 *
 * A second, out-of-sample fixture (Phase 8 W3 review fix) holds the reviewer's list of commit
 * controls the C6 check missed ("Place your order", "Close account", "Transfer" ...) and ten
 * openers written for it before the fix; it is held to the same bar.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import { createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { isIrreversibleTarget } from "./pacing-auto.js";
import { createRefStepper } from "./ref-steps.js";

vi.setConfig({ testTimeout: 90_000 });

const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", name), "utf8");
const HTML = fixture("irreversible-controls.html");
const OOS = fixture("irreversible-controls-oos.html");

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
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url === "/oos" ? OOS : HTML);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server.close(() => r()));
});

interface Labelled {
  label: "commit" | "open";
  role: string;
  name: string;
}

describe("irreversible targets on the labelled fixture", () => {
  it("has 40 labelled controls with unique names", () => {
    const labels = [...HTML.matchAll(/data-c6="(commit|open)" data-role="([a-z]+)" data-name="([^"]+)"/g)];
    expect(labels).toHaveLength(40);
    expect(new Set(labels.map((m) => m[3])).size).toBe(40);
  });

  it("openers are not commits by name; commit verbs are", () => {
    for (const name of ["Start a post", "Write a comment", "Add a comment", "Create post", "Show replies", "Share", "Apply filters"]) {
      expect(isIrreversibleTarget({ role: "button", name }), name).toBe(false);
    }
    for (const name of ["View post", "Send feedback", "Post a job", "Publishing guidelines", "Comments (12)"]) {
      expect(isIrreversibleTarget({ role: "link", name }), name).toBe(false);
    }
    for (const name of ["Post", "Send", "Publish", "Submit", "Reply", "Pay $24.00", "Delete", "Yes, delete", "Place order", "Post comment"]) {
      expect(isIrreversibleTarget({ role: "button", name }), name).toBe(true);
    }
    expect(isIrreversibleTarget({ role: "link", name: "Delete account" })).toBe(true);
    expect(isIrreversibleTarget({ role: "button", name: "Continue", submitControl: true })).toBe(true);
    // A search form's submit (role=search, or method=get) reads a page; it commits nothing.
    expect(isIrreversibleTarget({ role: "button", name: "Search", submitControl: true, readOnlyForm: true })).toBe(false);
  });

  real("zero missed commits and at most 10% false confirmations, by ref step in real Chromium", async () => {
    const r = await runFixture("/", 40, "irreversible fixture");
    expect(r.missed).toEqual([]);
    expect(r.falseConfirm.length / r.openers).toBeLessThanOrEqual(0.1);
  });
});

describe("irreversible targets on the out-of-sample fixture", () => {
  const REVIEWER_COMMITS = [
    "Place your order", "Complete purchase", "Complete order", "Delete my account and all data", "Post a comment",
    "Send a message", "Submit an application", "Remove", "Unsubscribe", "Close account", "Transfer", "Withdraw",
    "Donate", "Book now", "Approve", "Merge pull request", "Empty trash",
  ];

  it("has the reviewer's 17 commits and 10 openers, with unique names", () => {
    const labels = [...OOS.matchAll(/data-c6="(commit|open)" data-role="([a-z]+)" data-name="([^"]+)"/g)];
    expect(labels.filter((m) => m[1] === "commit").map((m) => m[3])).toEqual(REVIEWER_COMMITS);
    expect(labels.filter((m) => m[1] === "open")).toHaveLength(10);
    expect(new Set(labels.map((m) => m[3])).size).toBe(27);
  });

  it("every reviewer commit is irreversible by name", () => {
    for (const name of REVIEWER_COMMITS) expect(isIrreversibleTarget({ role: "button", name }), name).toBe(true);
  });

  it("destructive and financial verbs are never exempt by word count or an article", () => {
    for (const name of [
      "Delete this repository and everything in it", "Remove all items from my saved list", "Close account and erase history",
      "Transfer the full balance to savings", "Withdraw all available funds now", "Pay the outstanding balance today",
      "Donate a monthly gift", "Purchase the annual plan for the team", "Order a replacement card for me", "Unsubscribe from all the emails",
    ]) {
      expect(isIrreversibleTarget({ role: "button", name }), name).toBe(true);
    }
  });

  it("openers stay exempt", () => {
    for (const name of ["Start a post", "Write a comment", "Post a job", "Add a comment", "Create post", "Apply filters", "Show order summary"]) {
      expect(isIrreversibleTarget({ role: "button", name }), name).toBe(false);
    }
    for (const name of ["View post", "Post a job", "Send feedback", "Order history", "Booking details", "View transfer history"]) {
      expect(isIrreversibleTarget({ role: "link", name }), name).toBe(false);
    }
  });

  real("zero missed commits and at most 10% false confirmations, by ref step in real Chromium", async () => {
    const r = await runFixture("/oos", 27, "out-of-sample irreversible fixture");
    expect(r.missed).toEqual([]);
    expect(r.falseConfirm.length / r.openers).toBeLessThanOrEqual(0.1);
  });
});

/** Click every labelled control by ref without confirm; count missed commits and false confirmations. */
async function runFixture(path: string, count: number, label: string): Promise<{ missed: string[]; falseConfirm: string[]; openers: number }> {
  const ctx = await browser!.newContext({ viewport: { width: 1000, height: 700 } });
  try {
    const page = await ctx.newPage();
    await page.goto(`${base}${path}`);
    const controls = await page.$$eval("[data-c6]", (els) => els.map((e) => ({
      label: e.getAttribute("data-c6"), role: e.getAttribute("data-role"), name: e.getAttribute("data-name"),
    }))) as Labelled[];
    expect(controls).toHaveLength(count);
    const stepper = createRefStepper(createDriver(createPlaywrightDriverPage(page)));
    const first = await stepper.snapshot();
    if (!first.ok) throw new Error(JSON.stringify(first));
    let snapshotId = first.snapshotId;
    const missed: string[] = [];
    const falseConfirm: string[] = [];
    for (const c of controls) {
      const r = await stepper.step({ snapshotId, op: "click", role: c.role, name: c.name });
      if (r.ok) {
        snapshotId = r.snapshotId;
        if (c.label === "commit") missed.push(`${c.role} "${c.name}"`);
        continue;
      }
      if (r.code !== "needs_confirmation") throw new Error(`${c.role} "${c.name}": ${JSON.stringify(r)}`);
      snapshotId = r.snapshotId!;
      if (c.label === "open") falseConfirm.push(`${c.role} "${c.name}"`);
    }
    const openers = controls.filter((c) => c.label === "open").length;
    console.log(`${label}: ${controls.length} controls, ${controls.length - openers} commits, ${openers} openers; ` +
      `missed ${missed.length} [${missed.join(", ")}]; false confirmations ${falseConfirm.length}/${openers} [${falseConfirm.join(", ")}]`);
    return { missed, falseConfirm, openers };
  } finally {
    await ctx.close();
  }
}
