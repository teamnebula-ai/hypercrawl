/**
 * Controlled render-latency micro-benchmark: renders a fixed page set through each
 * config's own core render path (`fetchRenderedDocument`, as the crawl does), with the
 * configs interleaved in a fresh random order every round, and reports per config the
 * median and a bootstrap 95% CI of per-page render time (ms) and Chromium CPU time
 * (cpuMs), plus the paired difference against the first config.
 *
 *   tsx bench/exp/render-latency.ts --config configs.json [--rounds 5] [--urls urls.json]
 *     [--out results.jsonl] [--concurrency 6] [--repeat 4] [--wait-until load] [--no-lean]
 *
 * --concurrency / --repeat render that many pages at once (the live crawl runs 6), each
 * URL repeated; cpuMs is then the run's Chromium CPU per page.
 *
 * configs.json: [{ "name": "p6", "repo": "/abs/checkout", "env": { "K": "V" } }, ...]
 * Without --urls a local HTTP server serves deterministic generated fixtures (static,
 * JS-heavy, paint-heavy, many-subresource pages), so network noise is out. The guard
 * for private addresses is lifted for that run only (HYPERCRAWL_ALLOW_PRIVATE_NETWORK).
 */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFileSync, writeFileSync, appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mulberry32, percentile } from "./stats.js";

export interface RenderConfig {
  name: string;
  repo: string;
  env?: Record<string, string>;
}

export interface PageRow {
  config: string;
  round: number;
  url: string;
  ms: number;
  cpuMs: number;
  ok: boolean;
  /** Which repeat of this URL within the run (concurrent mode renders each URL several times). */
  occ?: number;
}

// ---------------------------------------------------------------- fixtures

const lorem = (i: number, words: number): string => {
  const vocab = ["render", "latency", "browser", "page", "crawl", "fixture", "stealth", "identity", "context", "network"];
  const out: string[] = [];
  for (let w = 0; w < words; w++) out.push(vocab[(i * 7 + w * 3) % vocab.length]!);
  return out.join(" ");
};

/** Deterministic fixture pages, keyed by path. All content is generated here. */
export function fixturePages(): Record<string, { type: string; body: string; delayMs?: number }> {
  const pages: Record<string, { type: string; body: string; delayMs?: number }> = {};
  const css = `body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:960px}
.card{box-shadow:0 4px 24px rgba(0,0,0,.25);border-radius:12px;padding:16px;margin:12px;
background:linear-gradient(135deg,#fafafa,#e0e8ff)}h1{font-size:40px}`;
  // 1. Static article.
  pages["/static"] = {
    type: "text/html",
    body: `<!doctype html><html><head><title>Static</title><style>${css}</style></head><body><article><h1>Static article</h1>${Array.from(
      { length: 120 },
      (_, i) => `<p>${lorem(i, 60)}</p>`,
    ).join("")}</article></body></html>`,
  };
  // 2. JS-heavy: builds a large DOM before DOMContentLoaded, forcing layouts.
  pages["/js-heavy"] = {
    type: "text/html",
    body: `<!doctype html><html><head><title>JS heavy</title><style>${css}</style></head><body><main id="m"></main><script>
const m = document.getElementById('m'); let h = 0;
for (let i = 0; i < 4000; i++) { const d = document.createElement('div'); d.className = 'card';
  d.textContent = 'item ' + i + ' ${lorem(1, 20)}'; m.appendChild(d); if (i % 200 === 0) h += m.offsetHeight; }
let x = 0; for (let i = 0; i < 3e6; i++) x += Math.sqrt(i); document.title = 'JS heavy ' + (x > 0) + h;
</script></body></html>`,
  };
  // 3. Paint-heavy: large, effect-rich layers (shadows, gradients, blur, transforms).
  pages["/paint-heavy"] = {
    type: "text/html",
    body: `<!doctype html><html><head><title>Paint heavy</title><style>${css}
.tile{display:inline-block;width:280px;height:180px;margin:6px;border-radius:24px;
background:radial-gradient(circle at 30% 30%,#f0c,#03f 60%,#0c9);box-shadow:0 12px 48px rgba(0,0,0,.5);
filter:blur(1px) saturate(1.4);transform:rotate(3deg)}</style></head><body>${Array.from(
      { length: 300 },
      (_, i) => `<div class="tile">${lorem(i, 8)}</div>`,
    ).join("")}</body></html>`,
  };
  // 4. Canvas + animation: a full-viewport canvas redrawn every frame.
  pages["/canvas"] = {
    type: "text/html",
    body: `<!doctype html><html><head><title>Canvas</title><style>html,body{margin:0}canvas{width:100vw;height:100vh;display:block}</style></head><body>
<canvas id="c"></canvas><p>${lorem(3, 200)}</p><script>
const c = document.getElementById('c'); c.width = innerWidth * devicePixelRatio; c.height = innerHeight * devicePixelRatio;
const g = c.getContext('2d'); let f = 0;
function draw(){ f++; for (let i = 0; i < 400; i++) { g.fillStyle = 'hsl(' + ((i * 7 + f) % 360) + ',80%,50%)';
  g.beginPath(); g.arc((i * 37 + f) % c.width, (i * 53) % c.height, 40, 0, 6.3); g.fill(); } requestAnimationFrame(draw); }
draw();
</script></body></html>`,
  };
  // 5. Many subresources: 24 scripts and 12 stylesheets, each delayed a little.
  const subs: string[] = [];
  for (let i = 0; i < 12; i++) {
    pages[`/res/s${i}.css`] = { type: "text/css", body: `.c${i}{color:#${(i * 111111) % 999999}}`, delayMs: 15 };
    subs.push(`<link rel="stylesheet" href="/res/s${i}.css">`);
  }
  for (let i = 0; i < 24; i++) {
    pages[`/res/j${i}.js`] = { type: "text/javascript", body: `window.__f${i} = ${i};`, delayMs: 15 };
    subs.push(`<script src="/res/j${i}.js"></script>`);
  }
  pages["/many-subresources"] = {
    type: "text/html",
    body: `<!doctype html><html><head><title>Subresources</title>${subs.join("")}<style>${css}</style></head><body>${Array.from(
      { length: 40 },
      (_, i) => `<p class="c${i % 12}">${lorem(i, 40)}</p>`,
    ).join("")}</body></html>`,
  };
  // 6. SPA: content fetched as JSON and rendered (before DOMContentLoaded via a sync XHR
  // would be atypical; this renders after a fetch, like most SPAs).
  pages["/api/items.json"] = { type: "application/json", body: JSON.stringify(Array.from({ length: 300 }, (_, i) => lorem(i, 12))), delayMs: 30 };
  pages["/spa"] = {
    type: "text/html",
    body: `<!doctype html><html><head><title>SPA</title><style>${css}</style></head><body><div id="app">Loading</div><script>
fetch('/api/items.json').then(r => r.json()).then(items => { document.getElementById('app').innerHTML =
  items.map((t, i) => '<div class="card"><h3>Item ' + i + '</h3><p>' + t + '</p></div>').join(''); });
</script></body></html>`,
  };
  return pages;
}

export const FIXTURE_PATHS = ["/static", "/js-heavy", "/paint-heavy", "/canvas", "/many-subresources", "/spa"];

export async function startFixtureServer(): Promise<{ server: Server; base: string }> {
  const pages = fixturePages();
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const page = pages[path];
    if (!page) {
      res.writeHead(404).end();
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { "content-type": page.type, "cache-control": "no-store" }).end(page.body);
    }, page.delayMs ?? 0);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

// ---------------------------------------------------------------- stats

export const median = (xs: readonly number[]): number => percentile(xs, 50);

/** Bootstrap 95% CI of the median (resampling pages with replacement). */
export function bootstrapMedianCI(xs: readonly number[], resamples = 4000, seed = 20261213): [number, number] {
  if (!xs.length) return [Number.NaN, Number.NaN];
  const rng = mulberry32(seed);
  const meds: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const s: number[] = [];
    for (let i = 0; i < xs.length; i++) s.push(xs[Math.floor(rng() * xs.length)]!);
    meds.push(median(s));
  }
  return [percentile(meds, 2.5), percentile(meds, 97.5)];
}

/**
 * Paired per-(url, round) differences b - a, their median and a bootstrap CI that
 * resamples URLs (clusters) with replacement.
 */
export function pairedMedianDiff(
  rows: readonly PageRow[],
  a: string,
  b: string,
  field: "ms" | "cpuMs",
  resamples = 4000,
  seed = 20261213,
): { n: number; median: number; lo: number; hi: number } {
  const key = (r: PageRow) => `${r.url}\u0000${r.round}\u0000${r.occ ?? 0}`;
  const as = new Map(rows.filter((r) => r.config === a && r.ok).map((r) => [key(r), r]));
  const byUrl = new Map<string, number[]>();
  for (const r of rows) {
    if (r.config !== b || !r.ok) continue;
    const ra = as.get(key(r));
    if (!ra) continue;
    (byUrl.get(r.url) ?? byUrl.set(r.url, []).get(r.url)!).push(r[field] - ra[field]);
  }
  const all = [...byUrl.values()].flat();
  if (!all.length) return { n: 0, median: Number.NaN, lo: Number.NaN, hi: Number.NaN };
  const groups = [...byUrl.values()];
  const rng = mulberry32(seed);
  const meds: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const s: number[] = [];
    for (let i = 0; i < groups.length; i++) s.push(...groups[Math.floor(rng() * groups.length)]!);
    meds.push(median(s));
  }
  return { n: all.length, median: median(all), lo: percentile(meds, 2.5), hi: percentile(meds, 97.5) };
}

export function shuffled<T>(xs: readonly T[], rng: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function summarize(rows: readonly PageRow[], configs: readonly string[]): string {
  const base = configs[0]!;
  const lines = [
    `| config | n | median ms [95% CI] | median cpu ms [95% CI] | paired Δms vs ${base} [95% CI] | paired Δcpu ms vs ${base} [95% CI] |`,
    "|---|---|---|---|---|---|",
  ];
  const f = (x: number) => (Number.isFinite(x) ? Math.round(x).toString() : "-");
  for (const c of configs) {
    const ok = rows.filter((r) => r.config === c && r.ok);
    const ms = ok.map((r) => r.ms);
    const cpu = ok.map((r) => r.cpuMs);
    const [mlo, mhi] = bootstrapMedianCI(ms);
    const [clo, chi] = bootstrapMedianCI(cpu);
    const d = c === base ? null : pairedMedianDiff(rows, base, c, "ms");
    const dc = c === base ? null : pairedMedianDiff(rows, base, c, "cpuMs");
    lines.push(
      `| ${c} | ${ok.length} | ${f(median(ms))} [${f(mlo)}, ${f(mhi)}] | ${f(median(cpu))} [${f(clo)}, ${f(chi)}] | ${
        d ? `${f(d.median)} [${f(d.lo)}, ${f(d.hi)}]` : "-"
      } | ${dc ? `${f(dc.median)} [${f(dc.lo)}, ${f(dc.hi)}]` : "-"} |`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- runner

function runChild(cfg: RenderConfig, urlsFile: string, extraEnv: Record<string, string>, childOpts: Record<string, unknown> = {}): Promise<Array<Record<string, unknown>>> {
  const child = fileURLToPath(new URL("./render-latency-child.ts", import.meta.url));
  const tsx = join(dirname(fileURLToPath(import.meta.url)), "../../node_modules/.bin/tsx");
  return new Promise((resolve, reject) => {
    const p = spawn(tsx, [child, cfg.repo, urlsFile, JSON.stringify(childOpts)], {
      cwd: cfg.repo,
      env: { ...process.env, ...extraEnv, ...(cfg.env ?? {}) },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => {
      const rows = out
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      if (code !== 0 && !rows.length) reject(new Error(`${cfg.name} exited ${code}`));
      else resolve(rows);
    });
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const configs = JSON.parse(readFileSync(arg("--config") ?? "", "utf8")) as RenderConfig[];
  const rounds = Number(arg("--rounds") ?? 5);
  const out = arg("--out");
  const dir = mkdtempSync(join(tmpdir(), "render-latency-"));
  let urls: string[];
  let server: Server | undefined;
  const extraEnv: Record<string, string> = {};
  if (arg("--urls")) {
    urls = JSON.parse(readFileSync(arg("--urls")!, "utf8")) as string[];
  } else {
    const s = await startFixtureServer();
    server = s.server;
    urls = FIXTURE_PATHS.map((p) => s.base + p);
    extraEnv.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
  }
  const urlsFile = join(dir, "urls.json");
  writeFileSync(urlsFile, JSON.stringify(urls));
  const childOpts = {
    concurrency: Number(arg("--concurrency") ?? 1),
    repeat: Number(arg("--repeat") ?? 1),
    waitUntil: arg("--wait-until") === "load" ? "load" : "domcontentloaded",
    lean: !argv.includes("--no-lean"),
  };
  const rng = mulberry32(Number(arg("--seed") ?? 7));
  const rows: PageRow[] = [];
  const launches: Record<string, number[]> = {};
  for (let round = 1; round <= rounds; round++) {
    for (const cfg of shuffled(configs, rng)) {
      const res = await runChild(cfg, urlsFile, extraEnv, childOpts);
      const occ = new Map<string, number>();
      for (const r of res) {
        if (r.kind === "launch") (launches[cfg.name] ??= []).push(r.ms as number);
        if (r.kind !== "page") continue;
        const n = occ.get(r.url as string) ?? 0;
        occ.set(r.url as string, n + 1);
        const row: PageRow = { config: cfg.name, round, url: r.url as string, ms: r.ms as number, cpuMs: r.cpuMs as number, ok: r.ok as boolean, occ: n };
        rows.push(row);
        if (out) appendFileSync(out, JSON.stringify(row) + "\n");
      }
      process.stderr.write(`round ${round} ${cfg.name}: ${res.filter((r) => r.kind === "page").length} pages\n`);
    }
  }
  server?.close();
  console.log(summarize(rows, configs.map((c) => c.name)));
  console.log("\nlaunch + first render ms (median per config):");
  for (const c of configs) console.log(`  ${c.name}: ${Math.round(median(launches[c.name] ?? []))} (n=${launches[c.name]?.length ?? 0})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
