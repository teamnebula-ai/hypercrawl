/**
 * Launch Chromium for the integration tests without silently skipping when a
 * usable browser is on the machine. Order: EGRESS_TEST_CHROMIUM, Playwright's own
 * pinned build, then the newest headless shell / Chromium found in the
 * Playwright caches (PLAYWRIGHT_BROWSERS_PATH, ~/Library/Caches/ms-playwright,
 * ~/.cache/ms-playwright). With CI or SCRIPTS_REQUIRE_BROWSER=1 set, no browser
 * is an error instead of a skip.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";

function cachedExecutables(): string[] {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), "Library/Caches/ms-playwright"), join(homedir(), ".cache/ms-playwright")].filter(
    (r): r is string => !!r && r !== "0" && existsSync(r),
  );
  const out: Array<{ rev: number; path: string }> = [];
  for (const root of roots) {
    for (const dir of readdirSync(root)) {
      const m = /^(chromium_headless_shell|chromium)-(\d+)$/.exec(dir);
      if (!m) continue;
      const base = join(root, dir);
      const candidates =
        m[1] === "chromium_headless_shell"
          ? ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]
          : ["chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-linux64/chrome", "chrome-linux/chrome"];
      for (const c of candidates) if (existsSync(join(base, c))) out.push({ rev: Number(m[2]) * 2 + (m[1] === "chromium_headless_shell" ? 1 : 0), path: join(base, c) });
    }
  }
  return out.sort((a, b) => b.rev - a.rev).map((x) => x.path);
}

export async function launchTestChromium(): Promise<{ browser: Browser | null; tried: string[] }> {
  const tried: string[] = [];
  const attempts: Array<string | undefined> = [process.env.EGRESS_TEST_CHROMIUM || undefined, undefined, ...cachedExecutables()];
  const seen = new Set<string>();
  for (const executablePath of attempts) {
    const label = executablePath ?? "(playwright default)";
    if (seen.has(label)) continue;
    seen.add(label);
    try {
      return { browser: await chromium.launch(executablePath ? { executablePath } : {}), tried };
    } catch (err) {
      tried.push(`${label}: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  if (process.env.CI || process.env.SCRIPTS_REQUIRE_BROWSER === "1") throw new Error(`no Chromium could be launched:\n${tried.join("\n")}`);
  process.stderr.write(`[scripts] SKIPPING real-Chromium tests, no browser launched:\n  ${tried.join("\n  ")}\n`);
  return { browser: null, tried };
}
