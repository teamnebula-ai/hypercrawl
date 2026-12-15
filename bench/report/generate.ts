/**
 * Results page generator.
 *
 *   npm run bench:report [-- --out bench/report/out/index.html --md docs/benchmark.md]
 *
 * Reads bench/baseline.json, every bench/results/*.json and the corpus manifest,
 * and writes:
 *   - bench/report/out/index.html  one self-contained HTML file (inline CSS, no
 *                                  scripts, no external assets; gitignored)
 *   - docs/benchmark.md            the committed summary
 *
 * Metrics only: nothing from a captured page (no HTML, titles or text) is read or
 * published; pages are referred to by corpus id and host.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BenchResults, SuiteResult } from "../lib/types.js";
import { BENCH_DIR, listDir, readJson } from "../lib/util.js";
import { CATEGORIES, loadManifest, type CorpusManifest } from "../live/corpus.js";
import { interpretKappa } from "../live/agreement.js";

const ROOT = path.resolve(BENCH_DIR, "..");

interface Loaded { file: string; r: BenchResults }

function loadResults(): Loaded[] {
  const out: Loaded[] = [];
  const base = path.join(BENCH_DIR, "baseline.json");
  if (fs.existsSync(base)) out.push({ file: "bench/baseline.json", r: readJson<BenchResults>(base) });
  const dir = path.join(BENCH_DIR, "results");
  for (const f of listDir(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const r = readJson<BenchResults>(path.join(dir, f));
      if (r && r.schema === 1 && r.suites) out.push({ file: `bench/results/${f}`, r });
    } catch { /* not a results file */ }
  }
  // bench/results/baseline.json is usually a copy of bench/baseline.json: list each run once.
  const seen = new Set<string>();
  return out
    .filter((l) => { const k = `${l.r.label}@${l.r.generatedAt}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.r.generatedAt.localeCompare(b.r.generatedAt));
}

const ran = (s: SuiteResult | undefined): s is SuiteResult => Boolean(s && !s.skipped && Object.keys(s.metrics).length > 0);

function fmt(v: number | undefined, pct = false): string {
  if (v === undefined || Number.isNaN(v)) return "—";
  if (pct) return `${(v * 100).toFixed(1)}%`;
  if (Number.isInteger(v)) return String(v);
  return String(Math.round(v * 10000) / 10000);
}

type Row = Array<string | number>;
interface Table { head: string[]; rows: Row[] }
interface Section { title: string; paras: string[]; tables: Table[]; list?: string[] }

const FIXTURE_KEYS: Record<string, Array<[string, boolean]>> = {
  "block-detection": [["accuracy", true], ["precision", true], ["recall", true], ["fpr", true], ["heldout.fpr", true], ["heldout.recall", true]],
  "data-intent": [["verdictCorrectRate", true], ["irrelevantSuccess", false], ["missedSuccess", false]],
  "extraction-heal": [["correct", false], ["wrong", false], ["abstained", false], ["netCorrect", false], ["recall", true]],
  "toolgen-validity": [["badSelectors", false], ["fieldRecall", true]],
  learning: [["learnedRate", true], ["costRatio", false], ["staleWrong", false], ["staleRecovered", false]],
  "tool-surface": [["defaultToolCount", false], ["defaultListBytes", false], ["defaultBytesRatio", false], ["allToolCount", false]],
};

function hostOf(u: string): string {
  try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return "?"; }
}

function skipClass(reason: string): string {
  if (/robots\.txt unreachable/.test(reason)) return "robots.txt unreachable (treated as disallow)";
  if (/robots/.test(reason)) return "robots.txt disallows the bench UA";
  if (/http 40[34]|410|gone/.test(reason)) return "page gone (404/410)";
  if (/fetch error/.test(reason)) return "fetch error / timeout";
  if (/not HTML/.test(reason)) return "not HTML";
  return "other";
}

export function buildSections(results: Loaded[], manifest: CorpusManifest | null): { generated: string; sections: Section[] } {
  const sections: Section[] = [];
  const fixture = [...results].reverse().find((l) => ran(l.r.suites["block-detection"]));
  const live = [...results].reverse().find((l) => ran(l.r.suites.live));
  const smoke = [...results].reverse().find((l) => ran(l.r.suites["live-smoke"]));
  const notMeasured = live?.r.suites.live?.notMeasured ?? {};

  // ---- headline
  const head: Section = { title: "Headline", paras: [], tables: [] };
  const lm = live?.r.suites.live?.metrics;
  if (lm) {
    head.paras.push(
      `Real-page corpus (${lm["corpus.pages"]} labelled pages, blind): block detection accuracy ${fmt(lm["block.accuracy"], true)}, ` +
      `recall ${fmt(lm["block.recall"], true)}, false-positive rate ${fmt(lm["block.fpr"], true)}; ` +
      `data-intent verdicts correct ${fmt(lm["dataIntent.verdictCorrectRate"], true)} of ${lm["dataIntent.n"]}; ` +
      `LLM-free field recall from the cheap data rung ${fmt(lm["extraction.cheapRungFieldRecall"], true)} of ${lm["extraction.fields"]} gold fields` +
      (lm["extraction.toolgenRan"] ? `; toolgen extraction accuracy ${fmt(lm["extraction.toolgen.accuracy"], true)}.` : "; toolgen (LLM) extraction not measured (no LLM provider configured for this run)."),
    );
  } else {
    head.paras.push("No live corpus run found in bench/results/ (run `BENCH_LIVE=1 npm run bench -- --suite live` with the corpus captured).");
  }
  const fm = fixture?.r.suites["block-detection"]?.metrics;
  if (fm) head.paras.push(`Hand-written fixtures (\`${fixture!.r.label}\`): block detection accuracy ${fmt(fm.accuracy, true)}, FPR ${fmt(fm.fpr, true)}.`);
  head.paras.push("The two are reported separately on purpose: fixture numbers come from pages we wrote; corpus numbers come from real pages we never tuned on.");
  sections.push(head);

  // ---- corpus
  if (manifest) {
    const sec: Section = { title: "Corpus", paras: [], tables: [] };
    const rows: Row[] = [];
    let tot = [0, 0, 0, 0, 0, 0];
    for (const c of CATEGORIES) {
      const es = manifest.entries.filter((e) => e.category === c);
      const r = [
        es.length,
        es.filter((e) => e.gold).length,
        es.filter((e) => e.gold?.blocked).length,
        es.filter((e) => e.gold?.dataIntent).length,
        es.filter((e) => e.gold?.extraction).length,
        manifest.skipped.filter((s) => s.category === c).length,
      ];
      tot = tot.map((t, i) => t + r[i]!);
      rows.push([c, ...r]);
    }
    rows.push(["total", ...tot]);
    sec.tables.push({ head: ["category", "pages", "labelled", "gold blocked", "data-intent labels", "extraction labels", "skipped URLs"], rows });
    const hosts = new Set(manifest.entries.map((e) => hostOf(e.url)));
    const dates = manifest.entries.map((e) => e.capturedAt.slice(0, 10)).sort();
    sec.paras.push(`${manifest.entries.length} pages from ${hosts.size} hosts, captured ${dates[0]} to ${dates[dates.length - 1]}; ${manifest.entries.filter((e) => e.rendered).length} also have a real-browser render.`);
    const classes = new Map<string, number>();
    for (const s of manifest.skipped) classes.set(skipClass(s.reason), (classes.get(skipClass(s.reason)) ?? 0) + 1);
    if (classes.size > 0) sec.tables.push({ head: ["skipped because", "URLs"], rows: [...classes.entries()].sort((a, b) => b[1] - a[1]) });
    const kinds = new Map<string, number>();
    for (const e of manifest.entries) if (e.gold?.blocked) {
      const k = (e.gold.blockKind ?? "other").replace(/^challenge:/, "challenge marker: ").replace(/"/g, "");
      kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    if (kinds.size > 0) sec.tables.push({ head: ["gold block kind", "pages"], rows: [...kinds.entries()].sort((a, b) => b[1] - a[1]) });
    sections.push(sec);
  }

  // ---- live metrics
  if (live && lm) {
    const sec: Section = { title: `Live corpus results (\`${live.r.label}\`, ${live.r.generatedAt.slice(0, 10)})`, paras: [], tables: [] };
    const rows: Row[] = [];
    for (const c of [...CATEGORIES, "all"]) {
      const p = c === "all" ? "block." : `block.${c}.`;
      if (lm[`${p}n`] === undefined) continue;
      rows.push([c, lm[`${p}n`]!, lm[`${p}blocked`]!, fmt(lm[`${p}accuracy`], true), lm[`${p}blocked`] ? fmt(lm[`${p}recall`], true) : "—", fmt(lm[`${p}fpr`], true), lm[`${p}fp`]!, lm[`${p}fn`]!]);
    }
    sec.tables.push({ head: ["category", "pages", "gold blocked", "accuracy", "recall", "FPR", "FP", "FN"], rows });
    if (lm["block.rendered.n"] !== undefined) {
      sec.paras.push(`Real-browser renders (${lm["block.rendered.n"]} pages, mostly SPAs): accuracy ${fmt(lm["block.rendered.accuracy"], true)}, recall ${fmt(lm["block.rendered.recall"], true)}, FPR ${fmt(lm["block.rendered.fpr"], true)}.`);
    }
    sec.tables.push({
      head: ["data intent", "value"],
      rows: [
        ["labelled needles", lm["dataIntent.n"]!],
        ["gold: structured-data rung should succeed", lm["dataIntent.goldSuccess"]!],
        ["rung claimed success", lm["dataIntent.predictedSuccess"]!],
        ["verdict correct", fmt(lm["dataIntent.verdictCorrectRate"], true)],
        ["irrelevant success (claimed, gold says no / needle absent)", lm["dataIntent.irrelevantSuccess"]!],
        ["missed success (gold says data is there, rung fell to markdown)", lm["dataIntent.missedSuccess"]!],
      ],
    });
    const ex: Row[] = [
      ["pages with extraction labels", lm["extraction.pages"]!],
      ["gold fields", lm["extraction.fields"]!],
      ["LLM-free: gold value present in the cheap data rung's output", fmt(lm["extraction.cheapRungFieldRecall"], true)],
    ];
    if (lm["extraction.toolgenRan"]) {
      ex.push(["toolgen + extract: correct", lm["extraction.toolgen.correct"]!], ["toolgen + extract: wrong", lm["extraction.toolgen.wrong"]!], ["toolgen + extract: abstained", lm["extraction.toolgen.abstained"]!], ["toolgen accuracy", fmt(lm["extraction.toolgen.accuracy"], true)]);
    } else {
      ex.push(["toolgen + extract (LLM)", notMeasured["extraction.toolgen"] ?? "not measured: no LLM provider configured for this run"]);
    }
    sec.tables.push({ head: ["extraction", "value"], rows: ex });
    const misses = (live.r.suites.live!.cases ?? []).filter((c) => c.goldBlocked !== c.predBlocked);
    if (misses.length > 0) {
      sec.list = misses.map((c) => `${c.goldBlocked ? "missed block" : "false positive"}: \`${c.id}\` (${hostOf(String(c.url))}, HTTP ${c.status}${c.blockKind ? `, ${c.blockKind}` : ""})`);
      sec.paras.push("Block-detection disagreements with gold (by corpus id and host; no page content):");
    }
    sections.push(sec);

    // ---- second vantages
    const names = [...new Set(Object.keys(lm).map((k) => k.match(/^vantage\.([\w-]+)\.block\.n$/)?.[1]).filter((x): x is string => Boolean(x)))].sort();
    if (names.length > 0) {
      const vrows: Row[] = names.map((v) => {
        const k = (s: string): number | undefined => lm[`vantage.${v}.${s}`];
        return [v, k("block.n") ?? 0, fmt(k("block.accuracy"), true), fmt(k("block.recall"), true), fmt(k("block.fpr"), true), k("paired") ?? 0, k("servedDisagreement") ?? 0, fmt(k("servedDisagreementRate"), true), k("predDisagreement") ?? 0];
      });
      sections.push({
        title: "Vantage comparison",
        paras: [
          "The same URLs re-captured from a second vantage (a browser-like user agent and/or an outbound proxy; `npm run bench:capture -- --from-manifest --vantage <name>`). " +
          "Served disagreement: pages where the site served a block to one vantage and not the other (by the labeller's rules on each snapshot, or a manual label). " +
          "Detector disagreement: pages where `looksBlocked` gave different verdicts on the two snapshots.",
        ],
        tables: [{ head: ["vantage", "pages", "block accuracy", "recall", "FPR", "paired with primary", "served disagreement", "served disagreement rate", "detector disagreement"], rows: vrows }],
      });
    }

    // ---- inter-labeller agreement
    const ag: Section = { title: "Inter-labeller agreement", paras: [], tables: [] };
    if (lm["agreement.block.n"] !== undefined) {
      const row = (name: string, k: string): Row => {
        const kappa = lm[`agreement.${k}.kappa`];
        return [name, lm[`agreement.${k}.n`] ?? 0, fmt(lm[`agreement.${k}.observed`], true), kappa === undefined ? "undefined" : fmt(kappa), kappa === undefined ? "—" : interpretKappa(kappa)];
      };
      ag.paras.push(`A second labeller labelled a stratified random sample with the first labeller's answers hidden (${lm["agreement.overlap"] ?? 0} overlapping pages, ${lm["agreement.unanswered"] ?? 0} unanswered). Cohen's kappa, Landis & Koch interpretation.`);
      ag.tables.push({ head: ["label", "pages", "observed agreement", "Cohen's kappa", "interpretation"], rows: [row("blocked", "block"), row("data intent (needle in machine-readable data)", "dataIntent")] });
    } else {
      ag.paras.push(notMeasured.agreement ?? "not measured: no second label file.");
    }
    sections.push(ag);
  }

  // ---- live smoke
  if (smoke) {
    const sm = smoke.r.suites["live-smoke"]!.metrics;
    sections.push({
      title: `Live smoke (\`${smoke.r.label}\`, ${smoke.r.generatedAt.slice(0, 10)})`,
      paras: ["Real network, a handful of public URLs fetched with plain HTTP and the honest bench user agent. A smoke check, not a benchmark."],
      tables: [{ head: ["metric", "value"], rows: [["URLs", sm.urls ?? 0], ["served normally", fmt(sm.okRate, true)], ["blocked", sm.blocked ?? 0], ["data rung succeeded", sm.dataSuccess ?? 0], ["mean wall time (ms)", fmt(sm.meanWallMs)]] }],
    });
  }

  // ---- fixtures
  if (fixture) {
    const sec: Section = { title: `Fixture suites (\`${fixture.r.label}\`, ${fixture.r.generatedAt.slice(0, 10)})`, paras: ["Offline, hand-written fixtures; gated in CI against bench/baseline.json."], tables: [] };
    const rows: Row[] = [];
    for (const [suite, keys] of Object.entries(FIXTURE_KEYS)) {
      const s = fixture.r.suites[suite];
      if (!ran(s)) continue;
      for (const [k, pct] of keys) if (s.metrics[k] !== undefined) rows.push([suite, k, fmt(s.metrics[k], pct)]);
    }
    const perf = fixture.r.suites.perf;
    if (ran(perf)) for (const fn of ["htmlToMarkdown", "extractEmbeddedData", "looksBlocked", "runExtractTool"]) if (perf.metrics[`${fn}.p50Ms`] !== undefined) rows.push(["perf", `${fn} p50 ms`, fmt(perf.metrics[`${fn}.p50Ms`])]);
    sec.tables.push({ head: ["suite", "metric", "value"], rows });
    sections.push(sec);
  }

  // ---- history
  const hist: Row[] = results.map((l) => {
    const b = l.r.suites["block-detection"]?.metrics;
    const d = l.r.suites["data-intent"]?.metrics;
    const x = l.r.suites["extraction-heal"]?.metrics;
    const le = l.r.suites.learning?.metrics;
    const lv = ran(l.r.suites.live) ? l.r.suites.live.metrics : undefined;
    return [
      l.r.generatedAt.slice(0, 16).replace("T", " "), l.r.label,
      fmt(b?.accuracy, true), fmt(b?.fpr, true), fmt(d?.verdictCorrectRate, true), fmt(x?.netCorrect), fmt(le?.learnedRate, true),
      lv ? fmt(lv["block.accuracy"], true) : "—", lv ? fmt(lv["block.fpr"], true) : "—", lv ? fmt(lv["block.recall"], true) : "—", lv ? fmt(lv["dataIntent.verdictCorrectRate"], true) : "—",
    ];
  });
  sections.push({
    title: "History",
    paras: ["Every result file found in bench/results/ plus the committed baseline, oldest first. Only the baseline is committed by default; other labels are local unless force-added."],
    tables: [{ head: ["generated (UTC)", "label", "fixture block acc", "fixture block FPR", "fixture data-intent", "fixture extraction net", "learning learned", "live block acc", "live block FPR", "live block recall", "live data-intent"], rows: hist }],
  });

  // ---- methodology
  sections.push({
    title: "Methodology",
    paras: [
      "**Capture.** `npm run bench:capture -- --list <file>` fetches each URL once with plain HTTP through the product's egress-guarded fetch (public addresses only), using a descriptive user agent that names the project (`HyperCrawlBench/1.0 ...`). robots.txt is fetched per origin and honoured for that token with the product's own robots parser; an unreachable robots.txt means do not crawl. Requests are spaced at least 1 s apart per host (longer when robots.txt sets a Crawl-delay). No cookies, logins, stealth, CAPTCHA solving or challenge waiting: whatever an honest automated client is served is what gets recorded, and a challenge page is kept as a blocked example. SPAs were also rendered once in a real browser through the product's browser layer, with stealth and challenge handling off.",
      "**Storage and privacy.** Raw snapshots (scrubbed HTML, status, a short allow-list of response headers, cookie names without values, final URL) live in `bench/corpus/raw/`, which is gitignored and never published. E-mail addresses, phone numbers, JWTs, cloud keys, CSRF/nonce/session tokens and credential query parameters are scrubbed before anything touches disk. Only `bench/corpus/manifest.json` is committed: URL, category, capture time, status, content hash and gold labels with their derivation. This page contains metrics only.",
      "**Labels.** Every page was labelled once. `bench/live/label.ts` proposes labels from the page itself with documented rules that do not use HyperCrawl's detection or extraction code (status codes, block-page titles, vendor challenge markers on near-empty pages; JSON-LD, inline JSON state and microdata; main-content headings), every proposal was reviewed by hand in a table, and corrections are recorded with a reason in `bench/corpus/label-overrides.json`. Each label carries its derivation in the manifest. Blocked means the response is not the requested content because of bot protection, rate limiting or an auth wall; an empty SPA shell or an unsupported-browser notice is not a block. A data-intent needle is a specific string visible on the page (a JSON-LD name/headline/title, the main heading, or the page title for client-rendered pages); its gold is success when that string appears in the page's machine-readable data (JSON-LD, inline JSON state including Next.js/Remix payloads, or microdata), else not. Extraction gold is 2-4 short fields per page (JSON-LD values checked to be visible on the page, prices next to a currency sign; or the main-content h1 and first h2).",
      "**Blind set.** The corpus is never used to tune block detection, data-intent or extraction. After the first scored run two bugs in the labeller's own rules were found (HTML entities in JSON-LD were not decoded; Next.js RSC payloads were not recognised as inline JSON) and fixed; re-running the rules changed 4 data-intent labels. No label was changed by hand to agree with a prediction.",
      "**Suite.** `BENCH_LIVE=1 npm run bench -- --suite live` reads the snapshots (no network) and runs `looksBlocked(html, status)`, the data waterfall with the intent-aware success predicate, and, only when an LLM is configured, toolgen + `runExtractTool` against the gold fields. Without an LLM the suite still reports whether the gold values appear in the cheap data rung's output. The live suite is not gated in CI (the corpus is not in git); `--gate` only compares it when both runs used the same corpus.",
    ],
    tables: [],
  });
  sections.push({
    title: "Caveats",
    paras: [
      "The corpus is one capture on one day from one network location with an honest bot user agent; sites change, and a browser-like UA or a residential IP would see different blocking. Category sizes are small (24-57 pages), so per-category rates move a lot with one page. Several hosts contribute more than one page (ATS boards, Shopify stores, news sites), so pages are not independent. Some sites refused via robots.txt and are absent, which biases the challenge category toward sites that allow crawling. The \`challenge\` category is the set of sites expected to protect themselves; its gold comes from what they actually served, and some served normal pages. The LLM-free field recall is optimistic for JSON-LD-derived fields (the cheap rung reads the same JSON-LD) and pessimistic for DOM-heading fields; it is not a substitute for the toolgen extraction score, which needs an LLM key. Labels were written by one reviewer with rule assistance; borderline cases (unsupported-browser interstitials, SPA shells, passive challenge scripts) are documented in the overrides file.",
    ],
    tables: [],
  });
  return { generated: new Date().toISOString(), sections };
}

// ---------------------------------------------------------------------------
// Rendering

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const mdInline = (s: string): string => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");

export function renderMarkdown(r: { generated: string; sections: Section[] }): string {
  const out: string[] = ["# HyperCrawl benchmark results", "", `Generated ${r.generated.slice(0, 16).replace("T", " ")} UTC by \`npm run bench:report\` from bench results JSON. Metrics only.`, ""];
  for (const s of r.sections) {
    out.push(`## ${s.title}`, "");
    for (const p of s.paras) out.push(p, "");
    if (s.list) { for (const l of s.list) out.push(`- ${l}`); out.push(""); }
    for (const t of s.tables) {
      out.push(`| ${t.head.join(" | ")} |`, `| ${t.head.map(() => "---").join(" | ")} |`);
      for (const row of t.rows) out.push(`| ${row.map((c) => String(c).replace(/\|/g, "\\|")).join(" | ")} |`);
      out.push("");
    }
  }
  return out.join("\n");
}

export function renderHtml(r: { generated: string; sections: Section[] }): string {
  const body: string[] = [];
  for (const s of r.sections) {
    body.push(`<section><h2>${mdInline(s.title)}</h2>`);
    for (const p of s.paras) body.push(`<p>${mdInline(p)}</p>`);
    if (s.list) body.push(`<ul>${s.list.map((l) => `<li>${mdInline(l)}</li>`).join("")}</ul>`);
    for (const t of s.tables) {
      body.push(`<div class="t"><table><thead><tr>${t.head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>`);
      for (const row of t.rows) body.push(`<tr>${row.map((c, i) => `<td${i > 0 && /^[\d.%—-]+$/.test(String(c)) ? ' class="n"' : ""}>${mdInline(String(c))}</td>`).join("")}</tr>`);
      body.push("</tbody></table></div>");
    }
    body.push("</section>");
  }
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>HyperCrawl benchmark results</title>
<style>
:root{color-scheme:light dark;--fg:#1d1d1f;--muted:#6e6e73;--line:#d2d2d7;--bg:#fff;--head:#f5f5f7}
@media (prefers-color-scheme:dark){:root{--fg:#f5f5f7;--muted:#a1a1a6;--line:#3a3a3c;--bg:#111;--head:#1c1c1e}}
body{font:15px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--fg);background:var(--bg);max-width:1100px;margin:0 auto;padding:32px 20px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:19px;margin:36px 0 10px;border-bottom:1px solid var(--line);padding-bottom:6px}
p,li{max-width:80ch}.meta{color:var(--muted);font-size:13px}code{font:12.5px ui-monospace,Menlo,monospace}
.t{overflow-x:auto}table{border-collapse:collapse;margin:10px 0 18px;font-size:13.5px}
th,td{border-bottom:1px solid var(--line);padding:5px 12px;text-align:left;white-space:nowrap}th{background:var(--head);font-weight:600}
td.n{text-align:right;font-variant-numeric:tabular-nums}
</style></head><body>
<h1>HyperCrawl benchmark results</h1>
<p class="meta">Generated ${esc(r.generated.slice(0, 16).replace("T", " "))} UTC by <code>npm run bench:report</code>. Metrics only: no third-party page content is included.</p>
${body.join("\n")}
</body></html>
`;
}

function main(): void {
  const argv = process.argv.slice(2);
  const arg = (name: string, d: string): string => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const outHtml = path.resolve(arg("--out", path.join(BENCH_DIR, "report", "out", "index.html")));
  const outMd = path.resolve(arg("--md", path.join(ROOT, "docs", "benchmark.md")));
  const report = buildSections(loadResults(), loadManifest());
  fs.mkdirSync(path.dirname(outHtml), { recursive: true });
  fs.writeFileSync(outHtml, renderHtml(report));
  fs.mkdirSync(path.dirname(outMd), { recursive: true });
  fs.writeFileSync(outMd, renderMarkdown(report));
  process.stderr.write(`bench:report: wrote ${path.relative(process.cwd(), outHtml)} and ${path.relative(process.cwd(), outMd)}\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) main();
