/**
 * Scoring for the public bot-detection test pages, ported from the Phase 7 W2 stealth
 * profiler's scorer (same detectors, same parsing rules): sannysoft failed rows,
 * CreepJS headless / like-headless / stealth percentages, BrowserScan's verdict,
 * Pixelscan's bot-check "Detected" sections and fingerprint verdict lines.
 */

export interface SannysoftRow {
  id?: string;
  cls?: string;
  t?: string;
  row?: string;
}

export function scoreSannysoft(rows: readonly SannysoftRow[] | undefined): string[] {
  const fails = new Set<string>();
  for (const r of rows ?? []) {
    if (!`${r.cls ?? ""}${r.t ?? ""}`.toLowerCase().includes("fail")) continue;
    const label = (r.row || r.id || "").replace(/\s+/g, " ").trim();
    if (label) fails.add(label);
  }
  return [...fails].sort();
}

export interface CreepjsScore {
  headless: number | null;
  likeHeadless: number | null;
  stealth: number | null;
  workerHeadlessUa: boolean;
}

export function scoreCreepjs(text: string): CreepjsScore {
  const out: CreepjsScore = { headless: null, likeHeadless: null, stealth: null, workerHeadlessUa: text.includes("HeadlessChrome") };
  for (const m of text.matchAll(/(\d+)% (like headless|headless|stealth)/g)) {
    const v = Number(m[1]);
    if (m[2] === "like headless") out.likeHeadless = v;
    else if (m[2] === "headless") out.headless = v;
    else out.stealth = v;
  }
  return out;
}

export function scoreBrowserscan(text: string, red: readonly string[] | undefined): { verdict: string | null; red: string[] } {
  const m = /Test Results:\n(\w+)/.exec(text);
  return { verdict: m ? m[1]! : null, red: [...(red ?? [])] };
}

export function scorePixelscanBot(text: string): string[] {
  return [...text.matchAll(/\n(\w+)\nDetected/g)].map((m) => m[1]!);
}

export function scorePixelscanFp(text: string): string[] {
  // Verdict lines are short; the page's help text also uses these words, in long sentences.
  return text.split("\n").map((l) => l.trim()).filter((l) => l.length <= 60 && /consistent|masking|automated behavior|proxy detected|fingerprint is/i.test(l)).slice(0, 6);
}

export interface ProbePage {
  text?: string;
  rows?: SannysoftRow[];
  red?: string[];
  error?: string;
  status?: number | null;
}

export interface BotProbeRaw {
  system: string;
  pages: Record<string, ProbePage | undefined>;
}

export interface BotSummary {
  system: string;
  sannysoftFails: string[] | null;
  creepjs: CreepjsScore | null;
  browserscan: { verdict: string | null; red: string[] } | null;
  pixelscanBotDetected: string[] | null;
  pixelscanFp: string[] | null;
  errors: Record<string, string>;
}

export function scoreBotProbe(raw: BotProbeRaw): BotSummary {
  const errors: Record<string, string> = {};
  const ok = (name: string): ProbePage | undefined => {
    const p = raw.pages[name];
    if (!p) return undefined;
    if (p.error) {
      errors[name] = p.error;
      return undefined;
    }
    return p;
  };
  const sanny = ok("sannysoft");
  const creep = ok("creepjs");
  const bscan = ok("browserscan");
  const pbot = ok("pixelscan-bot");
  const pfp = ok("pixelscan-fp");
  return {
    system: raw.system,
    sannysoftFails: sanny ? scoreSannysoft(sanny.rows) : null,
    creepjs: creep ? scoreCreepjs(creep.text ?? "") : null,
    browserscan: bscan ? scoreBrowserscan(bscan.text ?? "", bscan.red) : null,
    pixelscanBotDetected: pbot ? scorePixelscanBot(pbot.text ?? "") : null,
    pixelscanFp: pfp ? scorePixelscanFp(pfp.text ?? "") : null,
    errors,
  };
}
