import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const BENCH_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES_DIR = path.join(BENCH_DIR, "fixtures");

export function readText(p: string): string {
  return fs.readFileSync(p, "utf8");
}

export function readJson<T>(p: string): T {
  return JSON.parse(readText(p)) as T;
}

/** Sorted list of entries in a directory (deterministic order). */
export function listDir(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}

/** Collapse whitespace and trim, for value comparison. */
export function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function ratio(num: number, den: number): number {
  return den === 0 ? 0 : round(num / den);
}

export function round(n: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
