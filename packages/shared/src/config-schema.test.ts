/**
 * Enforcement for the env schema in config.ts:
 *  - every env var the source reads is declared (or is a standard OS/tooling var);
 *  - every declared var is still read somewhere (no stale docs);
 *  - the committed .env.example and docs/CONFIG.md match the generator.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENV_PATTERNS, ENV_VARS, describeConfig, isDeclaredEnvVar, loadEnvConfig, redactEnvValue } from "./config.js";
import { renderConfigMarkdown, renderEnvExample } from "./config-docs.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Standard process / OS / tooling variables that are not HyperCrawl configuration. */
const STANDARD = new Set([
  "NODE_ENV", "PATH", "HOME", "CI", "USER", "SHELL", "TERM", "LANG", "TZ", "TMPDIR", "PWD",
  "DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "GNOME_KEYRING_CONTROL", "KDE_FULL_SESSION",
  "XDG_CURRENT_DESKTOP", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK", "CLOUDSDK_CONFIG",
  "DOCKER_HOST", "TESTCONTAINERS_RYUK_DISABLED",
]);

/** Declared on purpose before any code reads them (another workstream adds the reader). */
const PRE_DECLARED = new Set(["HYPERCRAWL_TOOLSETS"]);
/** Read only by shell scripts outside the scanned tree. */
const SHELL_ONLY = new Set(["HYPERCRAWL_SEARXNG_PROXIES", "HYPERCRAWL_NODE"]);
/** Read through loadConfig() in config.ts itself (excluded from the scan). */
const VIA_LOAD_CONFIG = new Set(["HYPERCRAWL_DATA_DIR", "HYPERCRAWL_LOG_LEVEL", "HYPERCRAWL_COOKIE_SYNC_TTL", "HYPERCRAWL_WS_HOST", "HYPERCRAWL_WS_PORT"]);
/** Read only by live-test helpers (excluded from the scan). */
const TEST_ONLY = new Set(["HYPERCRAWL_E2E_CODEX"]);
/** Read only by the bench/exp experiment harness (not product config). */
const EXPERIMENT_ONLY = new Set([
  "HYPERCRAWL_EXP_HOLDOUT", "HYPERCRAWL_EXP_DIR", "EXP_ARM_A_ROOT", "EXP_DB_A", "EXP_DB_B",
  "EGRESS_TEST_CHROMIUM", "PLAYWRIGHT_BROWSERS_PATH", "REVISIT_DB",
]);

function isExcluded(rel: string): boolean {
  return (
    /\.test\.[cm]?[jt]s$/.test(rel) ||
    /(^|\/)(test-helpers|__tests__|node_modules|fixtures|results)(\/|$)/.test(rel) ||
    /test-helpers\.[cm]?[jt]s$/.test(rel) ||
    /fixtures?\.[cm]?[jt]s$/.test(rel) ||
    /\.d\.ts$/.test(rel)
  );
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const rel = relative(ROOT, full);
    if (isExcluded(rel)) continue;
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.[cm]?[jt]s$/.test(name)) out.push(full);
  }
}

function sourceFiles(): string[] {
  const files: string[] = [];
  for (const pkg of readdirSync(join(ROOT, "packages"))) walk(join(ROOT, "packages", pkg, "src"), files);
  walk(join(ROOT, "bench"), files);
  walk(join(ROOT, "scripts"), files);
  return files;
}

const NAME = "[A-Z][A-Z0-9_]*[A-Z0-9]";

/** Every env var name a source file reads, by the patterns used in this repo. */
function envReads(src: string): Set<string> {
  const names = new Set<string>();
  const add = (n: string | undefined) => n && names.add(n);
  // env.X / process.env.X / opts.env?.X / deps.env.X
  for (const m of src.matchAll(new RegExp(`\\b[\\w$]*[eE]nv\\??\\.(${NAME})\\b`, "g"))) add(m[1]);
  // env["X"] / process.env['X']
  for (const m of src.matchAll(new RegExp(`[eE]nv\\??\\.?\\[\\s*["'\`](${NAME})["'\`]\\s*\\]`, "g"))) add(m[1]);
  // const { A, B: b } = process.env
  for (const m of src.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:process\.)?env\b/g)) {
    for (const part of m[1]!.split(",")) add(part.split(/[:=]/)[0]!.trim().match(new RegExp(`^${NAME}$`))?.[0]);
  }
  // helper(env, "A", "B") — pick, isSet, intSetting, absoluteDirEnv, ...
  for (const m of src.matchAll(/\b[\w$]+\(\s*(?:[\w$]+\.)*[\w$]*[eE]nv\w*\s*,\s*((?:["'][A-Z][A-Z0-9_]*["']\s*,?\s*)+)/g)) {
    for (const s of m[1]!.matchAll(/["']([A-Z][A-Z0-9_]*)["']/g)) add(s[1]);
  }
  // Any HyperCrawl- or Hermes-prefixed name anywhere (constants, arrays, messages).
  for (const m of src.matchAll(/\b((?:HYPERCRAWL|HERMES)_[A-Z0-9_]*[A-Z0-9])\b/g)) add(m[1]);
  return names;
}

function scan(): Map<string, string[]> {
  const where = new Map<string, string[]>();
  for (const file of sourceFiles()) {
    if (file.endsWith(join("shared", "src", "config.ts"))) continue; // the schema itself
    for (const name of envReads(readFileSync(file, "utf8"))) {
      const list = where.get(name) ?? [];
      list.push(relative(ROOT, file));
      where.set(name, list);
    }
  }
  return where;
}

describe("env schema enforcement", () => {
  const reads = scan();

  it("finds the env reads it is meant to find", () => {
    expect(envReads(`const a = process.env.FOO_BAR; const b = env["BAZ_QUX"]; const { ONE_A, TWO_B: x } = process.env; pick(env, "THREE_C", "FOUR_D");`))
      .toEqual(new Set(["FOO_BAR", "BAZ_QUX", "ONE_A", "TWO_B", "THREE_C", "FOUR_D"]));
    expect(reads.has("HYPERCRAWL_PROXY")).toBe(true);
    expect(reads.has("DATABASE_URL")).toBe(true);
  });

  it("declares every env var the source reads", () => {
    const undeclared = [...reads.entries()]
      .filter(([name, files]) => !STANDARD.has(name) && !isDeclaredEnvVar(name)
        && !(EXPERIMENT_ONLY.has(name) && files.every((f) => f.startsWith("bench/exp/"))))
      .map(([name, files]) => `${name} (${files.slice(0, 3).join(", ")})`);
    expect(undeclared, "declare these in packages/shared/src/config.ts, then run npm run gen:env").toEqual([]);
  });

  it("has no declared var that nothing reads", () => {
    const stale = Object.keys(ENV_VARS).filter((n) => !reads.has(n) && !PRE_DECLARED.has(n) && !SHELL_ONLY.has(n) && !VIA_LOAD_CONFIG.has(n) && !TEST_ONLY.has(n));
    expect(stale).toEqual([]);
    for (const p of ENV_PATTERNS) expect([...reads.keys()].some((n) => n.startsWith(p.prefix)), p.prefix).toBe(true);
  });

  it("keeps .env.example and docs/CONFIG.md in sync with the schema", () => {
    expect(readFileSync(join(ROOT, ".env.example"), "utf8"), "run npm run gen:env").toBe(renderEnvExample());
    expect(readFileSync(join(ROOT, "docs", "CONFIG.md"), "utf8"), "run npm run gen:env").toBe(renderConfigMarkdown());
  });
});

describe("loadEnvConfig", () => {
  it("returns typed defaults for an empty environment", () => {
    const { values, issues, ok } = loadEnvConfig({});
    expect(ok).toBe(true);
    expect(issues).toEqual([]);
    expect(values.HYPERCRAWL_WS_PORT).toBe(9867);
    expect(values.HYPERCRAWL_STEALTH).toBe(true);
    expect(values.HYPERCRAWL_ALLOW_PRIVATE_NETWORK).toBe(false);
    expect(values.HYPERCRAWL_ALLOWED_HOSTS).toEqual([]);
    expect(values.HYPERCRAWL_PROXY_BYPASS).toBe(".gov,.mil");
    expect(values.HYPERCRAWL_TOOLSETS).toBe("verbs");
  });

  it("collects every invalid value instead of stopping at the first", () => {
    const { values, issues, ok } = loadEnvConfig({
      HYPERCRAWL_HTTP_PORT: "nope",
      HYPERCRAWL_WS_PORT: "0",
      HYPERCRAWL_LLM_PROVIDER: "openai",
      HYPERCRAWL_PUBLIC_URL: "not a url",
      HYPERCRAWL_OAUTH_SECRET: "short-secret-value",
    });
    expect(ok).toBe(false);
    expect(issues.filter((i) => i.level === "error").map((i) => i.name).sort()).toEqual(
      ["HYPERCRAWL_HTTP_PORT", "HYPERCRAWL_LLM_PROVIDER", "HYPERCRAWL_OAUTH_SECRET", "HYPERCRAWL_PUBLIC_URL", "HYPERCRAWL_WS_PORT"],
    );
    expect(values.HYPERCRAWL_WS_PORT).toBe(9867);
    expect(values.HYPERCRAWL_LLM_PROVIDER).toBe("anthropic");
    expect(JSON.stringify(issues)).not.toContain("short-secret-value");
  });

  it("parses flags, numbers and lists", () => {
    const { values } = loadEnvConfig({
      HYPERCRAWL_STEALTH: "false",
      HYPERCRAWL_BROWSER_MAX_USES: "7",
      HYPERCRAWL_ACQUIRE_MAX_USD: "Infinity",
      HYPERCRAWL_EXTENSION_IDS: " a, b ,,",
      HYPERCRAWL_PROXY_BYPASS: "",
    });
    expect(values.HYPERCRAWL_STEALTH).toBe(false);
    expect(values.HYPERCRAWL_BROWSER_MAX_USES).toBe(7);
    expect(values.HYPERCRAWL_ACQUIRE_MAX_USD).toBe(Infinity);
    expect(values.HYPERCRAWL_EXTENSION_IDS).toEqual(["a", "b"]);
    expect(values.HYPERCRAWL_PROXY_BYPASS).toBe("");
  });

  it("reads a deprecated alias with a warning", () => {
    const { values, issues } = loadEnvConfig({ UNBLOCKER_API_KEY: "k".repeat(20) });
    expect(values.HYPERCRAWL_UNBLOCKER_API_KEY).toBe("k".repeat(20));
    expect(issues).toEqual([{ name: "UNBLOCKER_API_KEY", level: "warning", message: "deprecated; rename to HYPERCRAWL_UNBLOCKER_API_KEY" }]);
  });

  it("validates per-site pattern variables", () => {
    const good = loadEnvConfig({ HYPERCRAWL_NATIVE_PROXY_X_COM: "http://u:p@proxy.invalid:1" });
    expect(Object.keys(good.dynamic)).toEqual(["HYPERCRAWL_NATIVE_PROXY_X_COM"]);
    expect(loadEnvConfig({ HYPERCRAWL_NATIVE_PROXY_X_COM: "garbage" }).ok).toBe(false);
  });

  it("redacts secrets to set/unset and length", () => {
    expect(redactEnvValue("ANTHROPIC_API_KEY", "sk-abcdef")).toBe("set (9 chars)");
    expect(redactEnvValue("ANTHROPIC_API_KEY", undefined)).toBe("unset");
    expect(redactEnvValue("HYPERCRAWL_HTTP_HOST", "0.0.0.0")).toBe("0.0.0.0");
    expect(redactEnvValue("SOMETHING_UNKNOWN", "x")).toBe("set (1 chars)");
  });

  it("describes every variable with a group and description", () => {
    const all = describeConfig();
    expect(all.length).toBe(Object.keys(ENV_VARS).length + ENV_PATTERNS.length);
    for (const d of all) expect(d.description.length).toBeGreaterThan(10);
  });
});
