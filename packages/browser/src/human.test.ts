/**
 * Human-behaviour primitives: seeded RNG, log-normal timing, curved mouse paths and
 * typing plans. Every statistical check runs on a fixed seed so it is reproducible;
 * the bounds are wide enough to hold for any reasonable seed, not tuned to one.
 */

import { describe, it, expect } from "vitest";
import {
  createHumanRng,
  sessionSeed,
  sampleLogNormal,
  thinkTimeMs,
  dwellMs,
  HUMAN_PRIORS,
  pickTargetPoint,
  planMousePath,
  planTyping,
  applyKeystrokes,
  type KeyStroke,
} from "./human.js";

function stats(xs: number[]): { mean: number; sd: number; cv: number; median: number } {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  const sorted = [...xs].sort((a, b) => a - b);
  return { mean, sd, cv: sd / mean, median: sorted[Math.floor(sorted.length / 2)]! };
}

describe("seeded RNG", () => {
  it("is reproducible for a seed and differs across seeds", () => {
    const a = createHumanRng("acct-1:session-1");
    const b = createHumanRng("acct-1:session-1");
    const c = createHumanRng("acct-1:session-2");
    const sa = Array.from({ length: 20 }, () => a.next());
    const sb = Array.from({ length: 20 }, () => b.next());
    const sc = Array.from({ length: 20 }, () => c.next());
    expect(sa).toEqual(sb);
    expect(sa).not.toEqual(sc);
    for (const x of sa) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it("seeds per identity and session", () => {
    expect(sessionSeed("id-a", "s1")).not.toBe(sessionSeed("id-a", "s2"));
    expect(sessionSeed("id-a", "s1")).not.toBe(sessionSeed("id-b", "s1"));
    expect(sessionSeed("id-a", "s1")).toBe(sessionSeed("id-a", "s1"));
  });

  it("normal() has the requested mean and sd", () => {
    const rng = createHumanRng(7);
    const xs = Array.from({ length: 5000 }, () => rng.normal(10, 2));
    const s = stats(xs);
    expect(s.mean).toBeGreaterThan(9.85);
    expect(s.mean).toBeLessThan(10.15);
    expect(s.sd).toBeGreaterThan(1.9);
    expect(s.sd).toBeLessThan(2.1);
  });
});

describe("log-normal timing", () => {
  it("sampleLogNormal centres on the median with the requested spread, clamped", () => {
    const rng = createHumanRng(11);
    const spec = { medianMs: 500, sigma: 0.5, minMs: 100, maxMs: 5000 };
    const xs = Array.from({ length: 4000 }, () => sampleLogNormal(rng, spec));
    const s = stats(xs);
    expect(s.median).toBeGreaterThan(470);
    expect(s.median).toBeLessThan(530);
    // Right-skewed: mean above median (log-normal mean = median * exp(sigma^2/2) ~ 1.13x).
    expect(s.mean).toBeGreaterThan(s.median * 1.05);
    const logs = xs.map(Math.log);
    const ls = stats(logs);
    expect(ls.sd).toBeGreaterThan(0.45);
    expect(ls.sd).toBeLessThan(0.55);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(100);
    expect(Math.max(...xs)).toBeLessThanOrEqual(5000);
  });

  it("think time is log-normal, never constant and never zero", () => {
    const rng = createHumanRng("think");
    const xs = Array.from({ length: 2000 }, () => thinkTimeMs(rng));
    const s = stats(xs);
    expect(s.median).toBeGreaterThan(HUMAN_PRIORS.thinkTime.medianMs * 0.9);
    expect(s.median).toBeLessThan(HUMAN_PRIORS.thinkTime.medianMs * 1.1);
    expect(s.cv).toBeGreaterThan(0.25);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(HUMAN_PRIORS.thinkTime.minMs);
    // Not quantized and not piling up on one value (a constant, a clamp, or a whole-ms
    // grid would all fail): no value repeats, and essentially none is a whole number.
    const repeats = new Map<number, number>();
    for (const x of xs) repeats.set(x, (repeats.get(x) ?? 0) + 1);
    expect(Math.max(...repeats.values())).toBeLessThanOrEqual(2);
    expect(xs.filter((x) => Number.isInteger(x)).length).toBeLessThan(20);
    // And it spreads over a wide range of whole milliseconds, not a narrow band.
    expect(new Set(xs.map((x) => Math.round(x))).size).toBeGreaterThan(800);
  });

  it("dwell grows with visible text and is capped", () => {
    const rng = createHumanRng("dwell");
    const avg = (words: number): number =>
      stats(Array.from({ length: 400 }, () => dwellMs(rng, words, { maxMs: 20_000 }))).median;
    const none = avg(0);
    const small = avg(50);
    const big = avg(400);
    expect(small).toBeGreaterThan(none);
    expect(big).toBeGreaterThan(small * 2);
    const capped = Array.from({ length: 200 }, () => dwellMs(rng, 100_000, { maxMs: 3000 }));
    expect(Math.max(...capped)).toBeLessThanOrEqual(3000);
    expect(Math.min(...Array.from({ length: 200 }, () => dwellMs(rng, 0, { maxMs: 3000 })))).toBeGreaterThan(0);
  });
});

describe("target point", () => {
  it("lands inside the box, scattered around but rarely on the exact centre", () => {
    const rng = createHumanRng("target");
    const box = { x: 100, y: 200, width: 120, height: 40 };
    let atCentre = 0;
    const xs: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const p = pickTargetPoint(rng, box);
      expect(p.x).toBeGreaterThan(box.x);
      expect(p.x).toBeLessThan(box.x + box.width);
      expect(p.y).toBeGreaterThan(box.y);
      expect(p.y).toBeLessThan(box.y + box.height);
      if (Math.abs(p.x - 160) <= 1 && Math.abs(p.y - 220) <= 1) atCentre++;
      xs.push(p.x);
    }
    expect(atCentre / 1000).toBeLessThan(0.05);
    // Still aimed at the centre on average (Fitts-style endpoint scatter).
    expect(Math.abs(stats(xs).mean - 160)).toBeLessThan(3);
  });
});

describe("mouse path", () => {
  const from = { x: 50, y: 400 };
  const to = { x: 650, y: 150 };

  it("starts after the origin, ends exactly on the target, with increasing time", () => {
    const rng = createHumanRng("path-1");
    const path = planMousePath(rng, from, to, { targetWidth: 80 });
    expect(path.length).toBeGreaterThan(10);
    const last = path[path.length - 1]!;
    expect(last.x).toBe(to.x);
    expect(last.y).toBe(to.y);
    for (let i = 1; i < path.length; i++) expect(path[i]!.t).toBeGreaterThan(path[i - 1]!.t);
    // Plausible duration for ~650 px at an 80 px target (Fitts): 0.3 s .. 2.5 s.
    expect(last.t).toBeGreaterThan(300);
    expect(last.t).toBeLessThan(2500);
  });

  it("is curved, not a straight line, but not wild", () => {
    const ratios: number[] = [];
    for (let s = 0; s < 100; s++) {
      const rng = createHumanRng(`curve-${s}`);
      const path = planMousePath(rng, from, to, { targetWidth: 80 });
      let len = 0;
      let prev = from;
      for (const p of path) {
        len += Math.hypot(p.x - prev.x, p.y - prev.y);
        prev = p;
      }
      ratios.push(Math.hypot(to.x - from.x, to.y - from.y) / len);
    }
    const s = stats(ratios);
    expect(s.mean).toBeLessThan(0.995);
    expect(s.mean).toBeGreaterThan(0.8);
    expect(Math.min(...ratios)).toBeGreaterThan(0.6);
    // Not identical across seeds.
    expect(s.sd).toBeGreaterThan(0.002);
  });

  it("overshoots and corrects on a fraction of movements", () => {
    let overshoots = 0;
    const n = 300;
    for (let s = 0; s < n; s++) {
      const rng = createHumanRng(`over-${s}`);
      const path = planMousePath(rng, from, to, { targetWidth: 80 });
      // Overshoot = some point lies past the target along the movement direction.
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const d = Math.hypot(dx, dy);
      const maxProj = Math.max(...path.map((p) => ((p.x - from.x) * dx + (p.y - from.y) * dy) / d));
      if (maxProj > d + 2) {
        overshoots++;
        expect(maxProj - d).toBeLessThan(d * 0.15);
      }
    }
    expect(overshoots / n).toBeGreaterThan(0.15);
    expect(overshoots / n).toBeLessThan(0.6);
  });

  it("has a bell-shaped speed profile (peak speed away from the ends)", () => {
    let mid = 0;
    for (let s = 0; s < 50; s++) {
      const rng = createHumanRng(`bell-${s}`);
      const path = planMousePath(rng, from, to, { targetWidth: 80, overshootRate: 0 });
      const speeds: number[] = [];
      let prev = { ...from, t: 0 };
      for (const p of path) {
        speeds.push(Math.hypot(p.x - prev.x, p.y - prev.y) / Math.max(1, p.t - prev.t));
        prev = p;
      }
      const peak = speeds.indexOf(Math.max(...speeds));
      if (peak > speeds.length * 0.2 && peak < speeds.length * 0.8) mid++;
    }
    expect(mid).toBeGreaterThanOrEqual(45);
  });

  it("a zero-length move is a single point", () => {
    const rng = createHumanRng("zero");
    const path = planMousePath(rng, to, to, { targetWidth: 10 });
    expect(path).toHaveLength(1);
    expect(path[0]).toMatchObject({ x: to.x, y: to.y });
  });
});

describe("typing plan", () => {
  const texts = [
    "hello world",
    "The quick brown fox jumps over the lazy dog.",
    "user.name+tag@example.test",
    "Ünïcödé — ok 123",
    "",
  ];

  it("always produces the exact final text, even with a high typo rate", () => {
    for (const text of texts) {
      for (let s = 0; s < 40; s++) {
        const rng = createHumanRng(`type-${s}`);
        const plan = planTyping(rng, text, { typoRate: 0.25 });
        expect(applyKeystrokes(plan)).toBe(text);
      }
    }
  });

  it("makes corrections at roughly the configured rate", () => {
    const text = "the quick brown fox jumps over the lazy dog ".repeat(20);
    const letters = [...text].filter((c) => /[a-z]/.test(c)).length;
    const rng = createHumanRng("typo-rate");
    const plan = planTyping(rng, text, { typoRate: 0.05 });
    const backspaces = plan.filter((k) => k.kind === "backspace").length;
    expect(backspaces / letters).toBeGreaterThan(0.025);
    expect(backspaces / letters).toBeLessThan(0.09);
    const none = planTyping(createHumanRng("typo-0"), text, { typoRate: 0 });
    expect(none.filter((k) => k.kind === "backspace")).toHaveLength(0);
  });

  it("default typo rate is low", () => {
    expect(HUMAN_PRIORS.typoRate).toBeGreaterThan(0);
    expect(HUMAN_PRIORS.typoRate).toBeLessThanOrEqual(0.02);
  });

  it("inter-key intervals vary like a person's (CV, no repeats, no zeros)", () => {
    const rng = createHumanRng("iki");
    const plan = planTyping(rng, "the quick brown fox jumps over the lazy dog", { typoRate: 0 });
    const ikis = plan.slice(1).map((k) => k.delayMs);
    const s = stats(ikis);
    expect(s.cv).toBeGreaterThan(0.25);
    expect(s.cv).toBeLessThan(1.2);
    expect(s.median).toBeGreaterThan(80);
    expect(s.median).toBeLessThan(350);
    expect(Math.min(...ikis)).toBeGreaterThan(20);
    let same = 0;
    for (let i = 1; i < ikis.length; i++) if (Math.abs(ikis[i]! - ikis[i - 1]!) < 1) same++;
    expect(same / ikis.length).toBeLessThan(0.05);
    for (const k of plan) expect(k.holdMs).toBeGreaterThan(20);
  });

  it("digraphs vary: alternating hands are faster than same-finger pairs", () => {
    const alt: number[] = [];
    const sameFinger: number[] = [];
    for (let s = 0; s < 200; s++) {
      // "ak": left->right hand. "ed": same finger (left middle).
      const a = planTyping(createHumanRng(`alt-${s}`), "ak", { typoRate: 0 });
      const f = planTyping(createHumanRng(`alt-${s}`), "ed", { typoRate: 0 });
      alt.push(a[1]!.delayMs);
      sameFinger.push(f[1]!.delayMs);
    }
    expect(stats(alt).mean).toBeLessThan(stats(sameFinger).mean * 0.85);
  });

  it("is reproducible for a seed", () => {
    const a: KeyStroke[] = planTyping(createHumanRng("rep"), "reproducible", { typoRate: 0.1 });
    const b: KeyStroke[] = planTyping(createHumanRng("rep"), "reproducible", { typoRate: 0.1 });
    expect(a).toEqual(b);
  });
});
