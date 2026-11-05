import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { lutimes, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanBrowserTemp } from "./browser-temp-cleanup.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-05T12:00:00Z");

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "hc-temp-clean-"));
  dirs.push(dir);
  return dir;
}

/** A leftover browser folder holding `bytes`, with everything in it last written `hoursAgo`. */
async function leftover(root: string, name: string, hoursAgo: number, bytes = 1000) {
  const dir = join(root, name);
  await mkdir(join(dir, "Default"), { recursive: true });
  await writeFile(join(dir, "Default", "Cookies"), Buffer.alloc(bytes));
  const at = new Date(NOW - hoursAgo * HOUR);
  await utimes(join(dir, "Default", "Cookies"), at, at);
  await utimes(join(dir, "Default"), at, at);
  await utimes(dir, at, at);
  return dir;
}

/** Chrome's lock, written when the browser started: as old as the rest of the folder. */
async function lock(dir: string, target: string) {
  await symlink(target, join(dir, "SingletonLock"));
  const at = new Date(NOW - 48 * HOUR);
  await lutimes(join(dir, "SingletonLock"), at, at);
  await utimes(dir, at, at);
}

const run = (dir: string, over: Partial<Parameters<typeof cleanBrowserTemp>[0]> = {}) =>
  cleanBrowserTemp({ dir, maxAgeMs: 24 * HOUR, now: () => NOW, isAlive: () => false, log: () => {}, ...over });

describe("cleanBrowserTemp", () => {
  it("removes every kind of browser leftover past the age limit and counts the bytes", async () => {
    const root = await setup();
    const old = await Promise.all(["puppeteer_dev_profile-aB3", "playwright_chromiumdev_profile-x1", "playwright-artifacts-y2",
      ".org.chromium.Chromium.z3", "org.chromium.Chromium.z4", ".com.google.Chrome.z5", "com.google.Chrome.z6"]
      .map((n) => leftover(root, n, 48)));
    const result = await run(root);
    expect(old.filter((d) => existsSync(d))).toEqual([]);
    expect(result).toMatchObject({ removed: 7, removedBytes: 7000, failed: 0 });
  });

  it("keeps a folder written inside the age limit, even when the folder itself looks old", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-busy", 48);
    const recent = new Date(NOW - HOUR);
    await utimes(join(dir, "Default", "Cookies"), recent, recent);
    expect((await run(root)).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it("keeps an old folder whose browser is still running", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-live", 48);
    await lock(dir, "hypercrawl-vm-4242");
    const result = await run(root, { isAlive: (pid) => pid === 4242 });
    expect(existsSync(dir)).toBe(true);
    expect(result).toMatchObject({ removed: 0, inUse: 1 });
  });

  it("removes an old folder whose browser process has died", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-dead", 48);
    await lock(dir, "hypercrawl-vm-4242");
    expect((await run(root)).removed).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  it("treats a lock it cannot read as in use", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-odd", 48);
    await lock(dir, "not-a-pid");
    expect((await run(root)).inUse).toBe(1);
    expect(existsSync(dir)).toBe(true);
  });

  it("never touches anything else in the temp directory", async () => {
    const root = await setup();
    const other = await leftover(root, "hypercrawl-important", 48);
    const near = await leftover(root, "my_puppeteer_dev_profile-x", 48);
    expect((await run(root)).removed).toBe(0);
    expect(existsSync(other) && existsSync(near)).toBe(true);
  });

  it("does not follow a matching symlink out of the temp directory", async () => {
    const root = await setup();
    const outside = await setup();
    const target = await leftover(outside, "keep", 48);
    await symlink(target, join(root, "puppeteer_dev_profile-link"));
    expect((await run(root)).removed).toBe(0);
    expect(existsSync(target)).toBe(true);
  });

  it("skips a folder another user owns", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-theirs", 48);
    expect((await run(root, { uid: (process.getuid?.() ?? 0) + 1 })).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it("reports a folder it could not delete and carries on with the rest", async () => {
    const root = await setup();
    const stuck = await leftover(root, "puppeteer_dev_profile-a", 48);
    const fine = await leftover(root, "puppeteer_dev_profile-b", 48);
    const logs: string[] = [];
    const result = await run(root, {
      log: (m) => logs.push(m),
      remove: async (p) => { if (p === stuck) throw new Error("EACCES"); await rm(p, { recursive: true, force: true }); },
    });
    expect(result).toMatchObject({ removed: 1, failed: 1 });
    expect(existsSync(fine)).toBe(false);
    expect(logs.join("\n")).toContain("EACCES");
  });
});
