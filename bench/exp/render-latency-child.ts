/**
 * One render-latency run: renders every URL once through a checkout's own
 * `fetchRenderedDocument` (the crawl's render path), in this process, and prints one JSON
 * line per page. Spawned by render-latency.ts so each config gets a fresh module graph
 * and a fresh browser pool. Usage: tsx render-latency-child.ts <repoRoot> <urls.json> [options.json]
 * options.json: { "waitUntil": "domcontentloaded" | "load", "lean": bool, "concurrency": n, "repeat": n }
 *
 * Per page: `ms` (wall time of the render call) and `cpuMs` (CPU time all descendant
 * processes of this one, i.e. Chromium, spent during the render, from `ps`).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [repo, urlsFile, optsJson] = process.argv.slice(2);
if (!repo || !urlsFile) throw new Error("usage: render-latency-child <repoRoot> <urls.json>");
const urls = JSON.parse(readFileSync(urlsFile, "utf8")) as string[];
// Options come as an argument, not env vars: every env var the source reads must be in the
// config schema, and these are bench-only.
const opts = (optsJson ? JSON.parse(optsJson) : {}) as { waitUntil?: "domcontentloaded" | "load"; lean?: boolean; concurrency?: number; repeat?: number };
const waitUntil = opts.waitUntil ?? "domcontentloaded";
const leanLoad = opts.lean !== false;

/** CPU seconds (user+sys, cumulative) of every live descendant of this process. */
function descendantCpuMs(): number {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="], { encoding: "utf8" });
  const kids = new Map<number, number[]>();
  const cpu = new Map<number, number>();
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    (kids.get(ppid) ?? kids.set(ppid, []).get(ppid)!).push(pid);
    // [[dd-]hh:]mm:ss.cc
    const t = m[3]!;
    const [days, rest] = t.includes("-") ? [Number(t.split("-")[0]), t.split("-")[1]!] : [0, t];
    const parts = rest.split(":").map(Number);
    let s = 0;
    for (const p of parts) s = s * 60 + p;
    cpu.set(pid, (days * 86400 + s) * 1000);
  }
  let total = 0;
  const stack = [...(kids.get(process.pid) ?? [])];
  while (stack.length) {
    const pid = stack.pop()!;
    total += cpu.get(pid) ?? 0;
    stack.push(...(kids.get(pid) ?? []));
  }
  return total;
}

const browser = await import(`${repo}/packages/core/src/browser.ts`);
const backend = await import(`${repo}/packages/core/src/backend/playwright.ts`).catch(() => null);

const concurrency = Math.max(1, Number(opts.concurrency ?? 1));
const repeat = Math.max(1, Number(opts.repeat ?? 1));

// Warm-up render (not reported): launches the pooled browser, so the reported pages
// measure the steady state a crawl sees, and the launch is reported on its own.
const launchStart = performance.now();
await browser.fetchRenderedDocument(urls[0]!, { waitUntil, leanLoad });
process.stdout.write(JSON.stringify({ kind: "launch", ms: performance.now() - launchStart }) + "\n");

async function render(url: string): Promise<{ ms: number; ok: boolean; bytes: number }> {
  const t0 = performance.now();
  try {
    const doc = await browser.fetchRenderedDocument(url, { waitUntil, leanLoad });
    return { ms: performance.now() - t0, ok: true, bytes: doc.html.length };
  } catch {
    return { ms: performance.now() - t0, ok: false, bytes: 0 };
  }
}

if (concurrency === 1 && repeat === 1) {
  for (const url of urls) {
    const cpu0 = descendantCpuMs();
    const r = await render(url);
    // CPU of processes alive at both samples (a renderer that exits in between is lost).
    const cpuMs = descendantCpuMs() - cpu0;
    process.stdout.write(JSON.stringify({ kind: "page", url, ms: r.ms, cpuMs, ok: r.ok, bytes: r.bytes }) + "\n");
  }
} else {
  // Concurrent mode (a crawl renders several pages at once): `concurrency` workers drain
  // the URL list repeated `repeat` times. Chromium CPU is sampled every 100 ms per
  // process (max seen per pid, so exited renderers keep what was last sampled) and
  // reported per run as cpuMs per rendered page on every row.
  const seen = new Map<number, number>();
  const sample = () => {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="], { encoding: "utf8" });
    const kids = new Map<number, number[]>();
    const cpu = new Map<number, number>();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
      if (!m) continue;
      (kids.get(Number(m[2])) ?? kids.set(Number(m[2]), []).get(Number(m[2]))!).push(Number(m[1]));
      const t = m[3]!;
      const [days, rest] = t.includes("-") ? [Number(t.split("-")[0]), t.split("-")[1]!] : [0, t];
      let s = 0;
      for (const p of rest.split(":").map(Number)) s = s * 60 + p;
      cpu.set(Number(m[1]), (days * 86400 + s) * 1000);
    }
    const stack = [...(kids.get(process.pid) ?? [])];
    while (stack.length) {
      const pid = stack.pop()!;
      seen.set(pid, Math.max(seen.get(pid) ?? 0, cpu.get(pid) ?? 0));
      stack.push(...(kids.get(pid) ?? []));
    }
  };
  sample();
  const base = new Map(seen);
  const timer = setInterval(sample, 100);
  const queue = Array.from({ length: repeat }, () => urls).flat();
  const rows: Array<{ url: string; ms: number; ok: boolean; bytes: number }> = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let url = queue.shift(); url !== undefined; url = queue.shift()) rows.push({ url, ...(await render(url)) });
    }),
  );
  clearInterval(timer);
  sample();
  let cpuTotal = 0;
  for (const [pid, v] of seen) cpuTotal += v - (base.get(pid) ?? 0);
  const cpuMs = cpuTotal / rows.length;
  for (const r of rows) process.stdout.write(JSON.stringify({ kind: "page", ...r, cpuMs }) + "\n");
}
await backend?.closeBrowserPools?.().catch(() => {});
process.exit(0);
