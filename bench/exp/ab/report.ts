/**
 * report.md for the agent-browser comparison: medians with bootstrap 95% CIs and n,
 * paired differences (HyperCrawl - agent-browser) with CIs, per output form. Nothing
 * is extrapolated: every number is over the rows given.
 */
import type { BotSummary } from "./bot-score.js";
import { pairedMedianDiff, pairedProportionDiff, proportion, summarize, type Proportion, type Summary } from "./metrics.js";

export type ReadSystem = "hypercrawl" | "agent-browser";

export interface ReadRow {
  system: ReadSystem;
  /** hypercrawl: markdown. agent-browser: snapshot, snapshot-i, text (get text body), read (rendered-tab read). */
  form: string;
  pageId: string;
  host: string;
  stratum: string;
  /** The first page this system loaded in the run (browser launch included). */
  cold: boolean;
  /** Which system went first on this page. */
  first: ReadSystem;
  /** Wall time to this output: hypercrawl the read call; agent-browser open + this command. */
  ms: number;
  /** agent-browser: the open command alone. */
  openMs?: number;
  chars: number;
  tokens: number;
  needle: boolean | null;
  keys: boolean | null;
  error?: string;
}

export interface ActionRow {
  system: string;
  taskId: string;
  success: boolean;
  ms: number;
  commands: number;
  tokens: number;
  why: string;
  error?: string;
}

export interface ResourceRow {
  system: ReadSystem;
  rep: number;
  /** Fresh start to the first page's output. */
  launchMs: number;
  peakRssMb: number;
}

export interface AbReportInput {
  reads: ReadRow[];
  actions: ActionRow[];
  bot: BotSummary[];
  resources: ResourceRow[];
  meta: Record<string, string>;
  notes: string[];
}

const f = (x: number) => (Number.isFinite(x) ? String(Math.round(x)) : "-");
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "-");
const ci = (s: Summary) => `${f(s.median)} [${f(s.lo)}, ${f(s.hi)}]`;
const pct = (p: Proportion) => (p.n ? `${p.k}/${p.n} (${Math.round(p.p * 100)}%) [${Math.round(p.lo * 100)}, ${Math.round(p.hi * 100)}]` : "-");
const uniq = <T>(xs: T[]) => [...new Set(xs)];

function readsSection(rows: ReadRow[]): string[] {
  const out: string[] = ["## Reads", ""];
  const forms = uniq(rows.map((r) => `${r.system}\u0000${r.form}`)).map((k) => k.split("\u0000") as [ReadSystem, string]);
  const pages = uniq(rows.map((r) => r.pageId));
  out.push(`Pages: ${pages.length}. Each system's first page is its cold start (browser launch included); "warm" excludes it. Tokens = characters / 4.`, "");
  out.push("| system | form | n | needle returned | read keys (all 3) | tokens median [95% CI] | chars median | warm ms median [95% CI] | errors |");
  out.push("|---|---|---|---|---|---|---|---|---|");
  for (const [sys, form] of forms) {
    const rs = rows.filter((r) => r.system === sys && r.form === form);
    const ok = rs.filter((r) => !r.error);
    out.push(`| ${sys} | ${form} | ${rs.length} | ${pct(proportion(rs.map((r) => r.needle)))} | ${pct(proportion(rs.map((r) => r.keys)))} | ` +
      `${ci(summarize(ok.map((r) => r.tokens)))} | ${f(summarize(ok.map((r) => r.chars)).median)} | ${ci(summarize(ok.filter((r) => !r.cold).map((r) => r.ms)))} | ${rs.length - ok.length} |`);
  }
  const ab = rows.filter((r) => r.system === "agent-browser" && r.form === forms.find(([s]) => s === "agent-browser")?.[1]);
  if (ab.some((r) => r.openMs !== undefined)) {
    out.push("", `agent-browser \`open\` alone (warm): ${ci(summarize(ab.filter((r) => !r.cold && !r.error && r.openMs !== undefined).map((r) => r.openMs!)))} ms, n=${ab.filter((r) => !r.cold && !r.error).length}.`);
  }

  out.push("", "### Paired differences (HyperCrawl − agent-browser), per agent-browser output form", "");
  out.push("Over pages where both returned without error (needle: all pages with both rows; an error counts as not returned).", "");
  out.push("| pair | n | Δ ms median [95% CI] | Δ tokens median [95% CI] | Δ needle-returned share [95% CI] (n) |");
  out.push("|---|---|---|---|---|");
  for (const [hs, hf] of forms.filter(([s]) => s === "hypercrawl")) {
    for (const [as, af] of forms.filter(([s]) => s === "agent-browser")) {
      const H = new Map(rows.filter((r) => r.system === hs && r.form === hf).map((r) => [r.pageId, r]));
      const A = new Map(rows.filter((r) => r.system === as && r.form === af).map((r) => [r.pageId, r]));
      const both = [...H.keys()].filter((k) => A.has(k));
      const clean = both.filter((k) => !H.get(k)!.error && !A.get(k)!.error);
      const dms = pairedMedianDiff(clean.map((k) => ({ key: k, a: A.get(k)!.ms, b: H.get(k)!.ms })));
      const dtok = pairedMedianDiff(clean.map((k) => ({ key: k, a: A.get(k)!.tokens, b: H.get(k)!.tokens })));
      const dn = pairedProportionDiff(both.map((k) => ({ cluster: H.get(k)!.host, a: A.get(k)!.needle, b: H.get(k)!.needle })));
      out.push(`| ${hs} ${hf} − ${as} ${af} | ${clean.length} | ${ci(dms)} | ${ci(dtok)} | ${f2(dn.diff)} [${f2(dn.lo)}, ${f2(dn.hi)}] (${dn.n}) |`);
    }
  }

  const hcOthers = forms.filter(([s, f]) => s === "hypercrawl" && f !== "markdown");
  if (hcOthers.length && forms.some(([s, f]) => s === "hypercrawl" && f === "markdown")) {
    out.push("", "### Paired differences between HyperCrawl forms (form − markdown)", "");
    out.push("Same pages, same server. ms/tokens over pages where both returned; needle and read keys over all pages with both rows (an error counts as not returned).", "");
    out.push("| pair | n | Δ ms median [95% CI] | Δ tokens median [95% CI] | Δ needle-returned share [95% CI] (n) | Δ read-keys share [95% CI] (n) |");
    out.push("|---|---|---|---|---|---|");
    const M = new Map(rows.filter((r) => r.system === "hypercrawl" && r.form === "markdown").map((r) => [r.pageId, r]));
    for (const [, hf] of hcOthers) {
      const H = new Map(rows.filter((r) => r.system === "hypercrawl" && r.form === hf).map((r) => [r.pageId, r]));
      const both = [...H.keys()].filter((k) => M.has(k));
      const clean = both.filter((k) => !H.get(k)!.error && !M.get(k)!.error);
      const dms = pairedMedianDiff(clean.map((k) => ({ key: k, a: M.get(k)!.ms, b: H.get(k)!.ms })));
      const dtok = pairedMedianDiff(clean.map((k) => ({ key: k, a: M.get(k)!.tokens, b: H.get(k)!.tokens })));
      const dn = pairedProportionDiff(both.map((k) => ({ cluster: H.get(k)!.host, a: M.get(k)!.needle, b: H.get(k)!.needle })));
      const dk = pairedProportionDiff(both.map((k) => ({ cluster: H.get(k)!.host, a: M.get(k)!.keys, b: H.get(k)!.keys })));
      out.push(`| hypercrawl ${hf} − hypercrawl markdown | ${clean.length} | ${ci(dms)} | ${ci(dtok)} | ${f2(dn.diff)} [${f2(dn.lo)}, ${f2(dn.hi)}] (${dn.n}) | ${f2(dk.diff)} [${f2(dk.lo)}, ${f2(dk.hi)}] (${dk.n}) |`);
    }
  }

  out.push("", "### Cold first page", "");
  out.push("| system | form | page | ms | error |", "|---|---|---|---|---|");
  for (const r of rows.filter((x) => x.cold)) out.push(`| ${r.system} | ${r.form} | ${r.pageId} | ${f(r.ms)} | ${r.error ?? ""} |`);

  out.push("", "### Order effect (warm, each system's primary form)", "");
  out.push("| system | form | went first: ms median (n) | went second: ms median (n) |", "|---|---|---|---|");
  for (const [sys, form] of forms) {
    const rs = rows.filter((r) => r.system === sys && r.form === form && !r.cold && !r.error);
    const a = rs.filter((r) => r.first === sys).map((r) => r.ms);
    const b = rs.filter((r) => r.first !== sys).map((r) => r.ms);
    out.push(`| ${sys} | ${form} | ${f(summarize(a).median)} (${a.length}) | ${f(summarize(b).median)} (${b.length}) |`);
  }

  const errs = rows.filter((r) => r.error);
  if (errs.length) {
    out.push("", "### Errors", "", "| system | form | page | error |", "|---|---|---|---|");
    for (const r of errs) out.push(`| ${r.system} | ${r.form} | ${r.pageId} | ${r.error!.replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 160)} |`);
  }
  return out;
}

function actionsSection(rows: ActionRow[]): string[] {
  const systems = uniq(rows.map((r) => r.system));
  const tasks = uniq(rows.map((r) => r.taskId));
  const out: string[] = ["## Actions (loopback fixtures)", ""];
  out.push("| system | success [95% CI] | wall ms median [95% CI] | commands / tool calls median | tokens read median [95% CI] |", "|---|---|---|---|---|");
  for (const s of systems) {
    const rs = rows.filter((r) => r.system === s);
    out.push(`| ${s} | ${pct(proportion(rs.map((r) => r.success)))} | ${ci(summarize(rs.map((r) => r.ms)))} | ${f(summarize(rs.map((r) => r.commands)).median)} | ${ci(summarize(rs.map((r) => r.tokens)))} |`);
  }
  out.push("", "### Per task (success, ms, commands, tokens)", "");
  out.push(`| task | ${systems.join(" | ")} |`, `|---|${systems.map(() => "---").join("|")}|`);
  for (const t of tasks) {
    const cells = systems.map((s) => {
      const r = rows.find((x) => x.system === s && x.taskId === t);
      return r ? `${r.success ? "OK" : "FAIL"} ${f(r.ms)} ms, ${r.commands}, ${r.tokens}${r.success ? "" : ` (${r.why.replace(/\|/g, "/").slice(0, 80)})`}` : "-";
    });
    out.push(`| ${t} | ${cells.join(" | ")} |`);
  }
  if (systems.includes("agent-browser")) {
    out.push("", "### Paired differences (system − agent-browser), per task", "");
    out.push("| pair | n | Δ ms median [95% CI] | Δ commands median [95% CI] | Δ tokens median [95% CI] | Δ success share [95% CI] |", "|---|---|---|---|---|---|");
    const A = new Map(rows.filter((r) => r.system === "agent-browser").map((r) => [r.taskId, r]));
    for (const s of systems.filter((x) => x !== "agent-browser")) {
      const B = rows.filter((r) => r.system === s && A.has(r.taskId));
      const pair = (k: "ms" | "commands" | "tokens") => pairedMedianDiff(B.map((r) => ({ key: r.taskId, a: A.get(r.taskId)![k], b: r[k] })));
      const ds = pairedProportionDiff(B.map((r) => ({ cluster: r.taskId, a: A.get(r.taskId)!.success, b: r.success })));
      out.push(`| ${s} − agent-browser | ${B.length} | ${ci(pair("ms"))} | ${ci(pair("commands"))} | ${ci(pair("tokens"))} | ${f2(ds.diff)} [${f2(ds.lo)}, ${f2(ds.hi)}] |`);
    }
  }
  return out;
}

function botSection(bot: BotSummary[]): string[] {
  const out: string[] = ["## Bot detection (one run per system, headless defaults)", ""];
  const list = (x: string[] | null) => (x === null ? "not measured" : x.length ? x.join(", ") : "none");
  const cols = bot.map((b) => b.system);
  out.push(`| detector | ${cols.join(" | ")} |`, `|---|${cols.map(() => "---").join("|")}|`);
  const row = (label: string, cell: (b: BotSummary) => string) => out.push(`| ${label} | ${bot.map(cell).join(" | ")} |`);
  row("sannysoft failed rows", (b) => list(b.sannysoftFails));
  row("CreepJS headless / like-headless / stealth %", (b) => (b.creepjs ? `${b.creepjs.headless ?? "-"} / ${b.creepjs.likeHeadless ?? "-"} / ${b.creepjs.stealth ?? "-"}` : "not measured"));
  row("CreepJS worker UA says HeadlessChrome", (b) => (b.creepjs ? (b.creepjs.workerHeadlessUa ? "yes" : "no") : "-"));
  row("BrowserScan verdict (red labels)", (b) => (b.browserscan ? `${b.browserscan.verdict ?? "-"} (${b.browserscan.red.join(", ") || "none"})` : "not measured"));
  row("Pixelscan bot-check Detected", (b) => list(b.pixelscanBotDetected));
  row("Pixelscan fingerprint", (b) => list(b.pixelscanFp));
  row("errors", (b) => Object.entries(b.errors).map(([k, v]) => `${k}: ${v.replace(/\|/g, "/").slice(0, 80)}`).join("; ") || "none");
  return out;
}

function resourcesSection(rows: ResourceRow[]): string[] {
  const out: string[] = ["## Resources (fresh start each repeat)", ""];
  out.push("| system | n | launch to first output ms median [95% CI] | peak RSS MB median [95% CI] |", "|---|---|---|---|");
  for (const s of uniq(rows.map((r) => r.system))) {
    const rs = rows.filter((r) => r.system === s);
    out.push(`| ${s} | ${rs.length} | ${ci(summarize(rs.map((r) => r.launchMs)))} | ${ci(summarize(rs.map((r) => r.peakRssMb)))} |`);
  }
  return out;
}

export function renderAbReport(i: AbReportInput): string {
  const out: string[] = ["# agent-browser vs HyperCrawl browser layer", ""];
  for (const [k, v] of Object.entries(i.meta)) out.push(`- ${k}: ${v}`);
  out.push("");
  if (i.reads.length) out.push(...readsSection(i.reads), "");
  if (i.actions.length) out.push(...actionsSection(i.actions), "");
  if (i.bot.length) out.push(...botSection(i.bot), "");
  if (i.resources.length) out.push(...resourcesSection(i.resources), "");
  out.push("## Fairness and gaps", "", ...i.notes.map((n) => `- ${n}`), "");
  return out.join("\n");
}
