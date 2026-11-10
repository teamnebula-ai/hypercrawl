import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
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

const run = (dir: string, over: Partial<Parameters<typeof cleanBrowserTemp>[0]> = {}) =>
  cleanBrowserTemp({ dir, maxAgeMs: 24 * HOUR, now: () => NOW, commands: async () => "", log: () => {}, ...over });

describe("cleanBrowserTemp", () => {
  it("removes every kind of leftover profile past the age limit and counts the bytes", async () => {
    const root = await setup();
    const old = await Promise.all(["puppeteer_dev_profile-aB3", "puppeteer_dev_chrome_profile-c4", "playwright_chromiumdev_profile-x1"]
      .map((n) => leftover(root, n, 48)));
    const result = await run(root);
    expect(old.filter((d) => existsSync(d))).toEqual([]);
    expect(result).toMatchObject({ removed: 3, removedBytes: 3000, failed: 0 });
  });

  it("keeps a folder written inside the age limit, even when the folder itself looks old", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-busy", 48);
    const recent = new Date(NOW - HOUR);
    await utimes(join(dir, "Default", "Cookies"), recent, recent);
    expect((await run(root)).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it("keeps an old folder a running browser names, with no lock file, as a headless browser leaves it", async () => {
    const root = await setup();
    const dir = await leftover(root, "playwright_chromiumdev_profile-live", 48);
    const result = await run(root, { commands: async () => `/opt/chrome --headless --user-data-dir=${dir} about:blank\n` });
    expect(existsSync(dir)).toBe(true);
    expect(result).toMatchObject({ removed: 0, inUse: 1 });
  });

  it("sees a real running process through ps", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-realproc", 48);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)", "--", `--user-data-dir=${dir}`], { stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      const live = await cleanBrowserTemp({ dir: root, maxAgeMs: 24 * HOUR, now: () => NOW, log: () => {} });
      expect(live).toMatchObject({ removed: 0, inUse: 1 });
      expect(existsSync(dir)).toBe(true);
    } finally {
      const exited = new Promise((resolve) => { if (child.exitCode !== null) resolve(null); else child.once("exit", resolve); });
      child.kill("SIGKILL");
      await exited;
    }
    const dead = await cleanBrowserTemp({ dir: root, maxAgeMs: 24 * HOUR, now: () => NOW, log: () => {} });
    expect(dead.removed).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  it("removes nothing when the process list cannot be read", async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-a", 48);
    await expect(run(root, { commands: async () => { throw new Error("ps missing"); } })).rejects.toThrow("ps missing");
    expect(existsSync(dir)).toBe(true);
  });

  // Mode 000 does not seal against root (Crow containers and some CI images).
  // GitHub-hosted runners use uid 1001, where the seal works as intended.
  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "keeps a folder it cannot fully read, because a recent write may be inside",
    async () => {
    const root = await setup();
    const dir = await leftover(root, "puppeteer_dev_profile-sealed", 48);
    await chmod(join(dir, "Default"), 0o000);
    const at = new Date(NOW - 48 * HOUR);
    await utimes(dir, at, at);
    try {
      expect((await run(root)).removed).toBe(0);
      expect(existsSync(dir)).toBe(true);
    } finally {
      try {
        await chmod(join(dir, "Default"), 0o755);
      } catch (err) {
        // Crow/overlay cleanup may already have removed Default after the seal.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  },
  );

  it("never touches anything else in the temp directory", async () => {
    const root = await setup();
    const kept = await Promise.all(["hypercrawl-important", "my_puppeteer_dev_profile-x", "org.chromium.Chromium.a1", "playwright-artifacts-b2"]
      .map((n) => leftover(root, n, 48)));
    expect((await run(root)).removed).toBe(0);
    expect(kept.every((d) => existsSync(d))).toBe(true);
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
