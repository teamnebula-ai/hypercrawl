import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureVantage, itemsFromManifest, parseArgs } from "../capture.js";
import type { PlainFetchResult } from "../adapters.js";
import { emptyManifest, entryId, manifestPath, sha256, type CorpusManifest } from "./corpus.js";
import {
  BROWSER_PROFILE,
  describeProxy,
  emptyVantages,
  loadVantageRaw,
  loadVantages,
  profileHeaders,
  saveVantages,
  scoreVantages,
  validateVantages,
  vantageRawPath,
  vantagesPath,
  type VantagesManifest,
} from "./vantage.js";
import { CAPTURE_UA } from "./corpus.js";
import { runLiveCorpus } from "./suite.js";

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "r4-vantage-"));
  tmpDirs.push(d);
  return d;
}

describe("capture args: second vantage", () => {
  it("reads the proxy from BENCH_CAPTURE_PROXY and the UA profile from --ua-profile", () => {
    const a = parseArgs(["--list", "x.txt", "--vantage", "browser-proxy", "--ua-profile", "browser"], { BENCH_CAPTURE_PROXY: "http://u:p@proxy.test:8080" });
    expect(a.vantage).toBe("browser-proxy");
    expect(a.uaProfile).toBe("browser");
    expect(a.proxy).toBe("http://u:p@proxy.test:8080");
  });

  it("--proxy wins over the env var; defaults are the primary vantage with the bench UA and no proxy", () => {
    expect(parseArgs(["--list", "x", "--vantage", "v2", "--proxy", "https://p2.test:1"], { BENCH_CAPTURE_PROXY: "http://p1.test:1" }).proxy).toBe("https://p2.test:1");
    const d = parseArgs(["--list", "x"], {});
    expect(d.vantage).toBe("primary");
    expect(d.uaProfile).toBe("bench");
    expect(d.proxy).toBeUndefined();
  });

  it("refuses a proxy or browser profile on the primary vantage, bad names, and non-HTTP proxies", () => {
    expect(() => parseArgs(["--list", "x", "--proxy", "http://p.test:1"], {})).toThrow(/separate vantage/);
    expect(() => parseArgs(["--list", "x", "--ua-profile", "browser"], {})).toThrow(/separate vantage/);
    expect(() => parseArgs(["--list", "x"], { BENCH_CAPTURE_PROXY: "http://p.test:1" })).not.toThrow(); // env alone does not force a vantage...
    expect(parseArgs(["--list", "x"], { BENCH_CAPTURE_PROXY: "http://p.test:1" }).proxy).toBeUndefined(); // ...and is not used for the primary one
    expect(() => parseArgs(["--list", "x", "--vantage", "primary", "--ua-profile", "browser"], {})).toThrow(/separate vantage/);
    expect(() => parseArgs(["--list", "x", "--vantage", "../evil"], {})).toThrow(/vantage name/);
    expect(() => parseArgs(["--list", "x", "--vantage", "v", "--ua-profile", "chrome"], {})).toThrow(/ua-profile/);
    expect(() => parseArgs(["--list", "x", "--vantage", "v", "--proxy", "socks5://p.test:1"], {})).toThrow(/http/);
  });

  it("--from-manifest recaptures the primary corpus URLs", () => {
    expect(parseArgs(["--from-manifest", "--vantage", "v"], {}).fromManifest).toBe(true);
    const m = emptyManifest();
    m.entries.push({ id: "a", url: "https://a.test/1", category: "docs", capturedAt: "2026-12-01T00:00:00Z", status: 200, finalUrl: "https://a.test/1", contentHash: sha256("x"), bytes: 1 });
    expect(itemsFromManifest(m)).toEqual([{ url: "https://a.test/1", category: "docs" }]);
  });
});

describe("UA profiles and proxy description", () => {
  it("the browser profile looks like a desktop Chrome navigation; the bench profile is the honest bench UA", () => {
    const b = profileHeaders("browser");
    expect(b.userAgent).toBe(BROWSER_PROFILE.userAgent);
    expect(b.userAgent).toMatch(/Mozilla\/5\.0 .*Chrome\/\d+/);
    expect(b.headers["sec-fetch-mode"]).toBe("navigate");
    expect(b.headers["accept-language"]).toMatch(/en/);
    expect(profileHeaders("bench").userAgent).toBe(CAPTURE_UA);
  });

  it("describes a proxy by host:port only, never credentials", () => {
    expect(describeProxy("http://user:secret@proxy.test:8080")).toBe("proxy.test:8080");
    expect(describeProxy("https://proxy.test")).toBe("proxy.test:443");
    expect(describeProxy("http://proxy.test")).toBe("proxy.test:80");
  });
});

describe("captureVantage", () => {
  it("writes snapshots to a separate vantage directory and a manifest keyed by vantage", async () => {
    const dir = tmp();
    const env = { BENCH_CORPUS_DIR: dir, BENCH_CAPTURE_PROXY: "http://u:secretpw@proxy.test:8080" };
    const args = { ...parseArgs(["--list", "x", "--vantage", "browser-proxy", "--ua-profile", "browser"], env), delayMs: 0 };
    const calls: Array<{ url: string; userAgent: string; headers?: Record<string, string>; proxy?: string }> = [];
    const fetch = async (url: string, o: { userAgent: string; timeoutMs: number; headers?: Record<string, string>; proxy?: string }): Promise<PlainFetchResult> => {
      calls.push({ url, userAgent: o.userAgent, ...(o.headers ? { headers: o.headers } : {}), ...(o.proxy ? { proxy: o.proxy } : {}) });
      if (url.endsWith("/robots.txt")) return { status: 404, finalUrl: url, headers: [], body: "" };
      if (url.startsWith("https://b.test")) return { status: 403, finalUrl: url, headers: [["content-type", "text/html"]], body: "<title>Access denied</title> mail jane@corp.example" };
      return { status: 200, finalUrl: url, headers: [["content-type", "text/html"]], body: "<html><title>Widget</title><body>ok</body></html>" };
    };
    const items = [{ url: "https://a.test/p/1", category: "product" as const }, { url: "https://b.test/x", category: "article" as const }];
    const r = await captureVantage(items, args, { fetch, env, log: () => {} });
    expect(r.captured).toBe(2);

    const v = loadVantages(env)!;
    expect(fs.existsSync(vantagesPath(env))).toBe(true);
    expect(v.vantages["browser-proxy"]).toBeDefined();
    const info = v.vantages["browser-proxy"]!;
    expect(info.uaProfile).toBe("browser");
    expect(info.userAgent).toBe(BROWSER_PROFILE.userAgent);
    expect(info.proxy).toBe("proxy.test:8080");
    expect(info.entries.map((e) => e.id).sort()).toEqual([entryId("https://a.test/p/1", "product"), entryId("https://b.test/x", "article")].sort());
    expect(JSON.stringify(v)).not.toContain("secretpw");
    expect(validateVantages(v)).toEqual([]);

    const rawB = loadVantageRaw("browser-proxy", entryId("https://b.test/x", "article"), env)!;
    expect(rawB.status).toBe(403);
    expect(rawB.html).not.toContain("jane@corp.example"); // scrubbed before it touches disk
    expect(fs.existsSync(vantageRawPath("browser-proxy", entryId("https://a.test/p/1", "product"), env))).toBe(true);
    expect(vantageRawPath("browser-proxy", "x", env)).toBe(path.join(dir, "vantages", "browser-proxy", "raw", "x.json"));

    // every request (robots.txt included) went through the proxy with the browser profile
    expect(calls.length).toBe(4);
    for (const c of calls) {
      expect(c.proxy).toBe("http://u:secretpw@proxy.test:8080");
      expect(c.userAgent).toBe(BROWSER_PROFILE.userAgent);
      expect(c.headers?.["sec-fetch-mode"]).toBe("navigate");
    }
    // the primary manifest is not touched
    expect(fs.existsSync(manifestPath(env))).toBe(false);
  });

  it("still honours robots.txt for the bench token from the second vantage", async () => {
    const dir = tmp();
    const env = { BENCH_CORPUS_DIR: dir };
    const args = { ...parseArgs(["--list", "x", "--vantage", "browser", "--ua-profile", "browser"], env), delayMs: 0 };
    const fetch = async (url: string): Promise<PlainFetchResult> =>
      url.endsWith("/robots.txt")
        ? { status: 200, finalUrl: url, headers: [], body: "User-agent: HyperCrawlBench\nDisallow: /\n" }
        : { status: 200, finalUrl: url, headers: [], body: "<html></html>" };
    const r = await captureVantage([{ url: "https://a.test/p/1", category: "product" }], args, { fetch, env, log: () => {} });
    expect(r.captured).toBe(0);
    expect(r.skipped).toBe(1);
    expect(loadVantages(env)!.vantages.browser!.skipped[0]!.reason).toMatch(/robots/);
  });
});

describe("validateVantages", () => {
  it("rejects page content and proxy credentials in the committed vantage manifest", () => {
    const v: VantagesManifest = emptyVantages();
    v.vantages.x = { name: "x", uaProfile: "bench", userAgent: CAPTURE_UA, proxy: "u:p@proxy.test:1", entries: [], skipped: [] };
    (v.vantages.x.entries as unknown[]).push({ id: "a", url: "https://a.test", category: "docs", capturedAt: "2026-12-01T00:00:00Z", status: 200, finalUrl: "https://a.test", contentHash: sha256("x"), bytes: 1, html: "<p>" });
    const errs = validateVantages(v).join("\n");
    expect(errs).toMatch(/credentials/);
    expect(errs).toMatch(/page content/);
  });
});

// ---------------------------------------------------------------------------
// scoring per vantage + cross-vantage block disagreement

function corpusWithVantage(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = tmp();
  const env = { BENCH_LIVE: "1", BENCH_CORPUS_DIR: dir };
  const okHtml = (t: string): string => `<html><head><title>${t}</title></head><body><main><h1>${t} heading text</h1><p>${"content ".repeat(50)}</p></main></body></html>`;
  const blockHtml = "<html><head><title>Access denied</title></head><body>Request blocked</body></html>";
  // primary: p1 ok, p2 ok, p3 blocked (403)
  const primary: Array<[string, number, string, boolean]> = [
    ["https://one.test/1", 200, okHtml("One"), false],
    ["https://two.test/2", 200, okHtml("Two"), false],
    ["https://three.test/3", 403, blockHtml, true],
  ];
  // second vantage: p1 ok, p2 BLOCKED (403), p3 served normally
  const second: Array<[string, number, string]> = [
    ["https://one.test/1", 200, okHtml("One")],
    ["https://two.test/2", 403, blockHtml],
    ["https://three.test/3", 200, okHtml("Three")],
  ];
  const m: CorpusManifest = emptyManifest();
  fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
  for (const [url, status, html, blocked] of primary) {
    const id = entryId(url, "docs");
    const hash = sha256(html);
    m.entries.push({ id, url, category: "docs", capturedAt: "2026-12-01T00:00:00Z", status, finalUrl: url, contentHash: hash, bytes: html.length, gold: { blocked, blockedDerivation: "rule", labelledHash: hash } });
    fs.writeFileSync(path.join(dir, "raw", `${id}.json`), JSON.stringify({ id, url, finalUrl: url, status, capturedAt: "2026-12-01T00:00:00Z", headers: {}, html }));
  }
  fs.writeFileSync(manifestPath(env), JSON.stringify(m));
  const v = emptyVantages();
  v.vantages.browser = { name: "browser", uaProfile: "browser", userAgent: BROWSER_PROFILE.userAgent, proxy: null, entries: [], skipped: [] };
  for (const [url, status, html] of second) {
    const id = entryId(url, "docs");
    v.vantages.browser.entries.push({ id, url, category: "docs", capturedAt: "2026-12-02T00:00:00Z", status, finalUrl: url, contentHash: sha256(html), bytes: html.length });
    fs.mkdirSync(path.dirname(vantageRawPath("browser", id, env)), { recursive: true });
    fs.writeFileSync(vantageRawPath("browser", id, env), JSON.stringify({ id, url, finalUrl: url, status, capturedAt: "2026-12-02T00:00:00Z", headers: {}, html }));
  }
  saveVantages(v, env);
  return { dir, env };
}

describe("scoreVantages", () => {
  it("scores block detection per vantage and counts cross-vantage disagreement", () => {
    const { env } = corpusWithVantage();
    const detect = (_html: string, status?: number): boolean => (status ?? 200) >= 400;
    const r = scoreVantages(env, detect);
    expect(r.metrics.vantages).toBe(1);
    expect(r.metrics["vantage.browser.block.n"]).toBe(3);
    expect(r.metrics["vantage.browser.block.accuracy"]).toBe(1);
    expect(r.metrics["vantage.browser.paired"]).toBe(3);
    // the sites served a block to one vantage and not the other on p2 and p3
    expect(r.metrics["vantage.browser.servedDisagreement"]).toBe(2);
    expect(r.metrics["vantage.browser.servedDisagreementRate"]).toBeCloseTo(2 / 3, 4);
    // the detector's verdicts also differ between vantages on p2 and p3
    expect(r.metrics["vantage.browser.predDisagreement"]).toBe(2);
    // no stored vantage gold: the block labels come from the labeller's rules on the vantage snapshot
    expect(r.metrics["vantage.browser.goldFromRules"]).toBe(3);
    expect(r.cases.filter((c) => c.servedDisagreement).map((c) => c.url).sort()).toEqual(["https://three.test/3", "https://two.test/2"]);
  });

  it("reports nothing when there is no vantage manifest", () => {
    const dir = tmp();
    expect(scoreVantages({ BENCH_CORPUS_DIR: dir }, () => false).metrics).toEqual({});
  });

  it("the live suite reports per-vantage metrics alongside the primary ones", async () => {
    const { env } = corpusWithVantage();
    const r = await runLiveCorpus(env, { llm: null });
    expect(r.metrics["corpus.pages"]).toBe(3);
    expect(r.metrics["vantage.browser.block.n"]).toBe(3);
    expect(r.metrics["vantage.browser.servedDisagreement"]).toBe(2);
  });
});
