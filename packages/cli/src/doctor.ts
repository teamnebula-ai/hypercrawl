/**
 * `hypercrawl doctor`: a pass/warn/fail table of what this environment can do,
 * each problem with a one-line fix. `--json` prints the same as JSON. Exits
 * non-zero when any check fails.
 *
 * Never prints a secret value: credentials appear only as set/unset (and at most
 * their length), and probe errors are scrubbed of connection strings.
 */
import { existsSync } from "node:fs";
import { llmEnabled, loadEnvConfig, type EnvConfig } from "@hypercrawl/shared";

type Env = Record<string, string | undefined>;

export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  status: CheckStatus;
  summary: string;
  /** What to do about a warn/fail. */
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorDeps {
  nodeVersion?: string;
  /** Executable path of the configured browser engine, or null when unknown. */
  browserPath?: (engine: "playwright" | "puppeteer") => Promise<string | null>;
  /** Resolve when the database answers `select 1`; reject otherwise. */
  probeDb?: (connectionString: string) => Promise<void>;
  fileExists?: (path: string) => boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase()) || host.startsWith("127.");
}

async function defaultBrowserPath(engine: "playwright" | "puppeteer"): Promise<string | null> {
  const { getBackend } = await import("@hypercrawl/core");
  try {
    return getBackend(engine).executablePath() ?? null;
  } catch {
    return null;
  }
}

async function defaultProbeDb(connectionString: string): Promise<void> {
  const pg = await import("pg");
  const Client = pg.default?.Client ?? (pg as unknown as { Client: typeof pg.default.Client }).Client;
  const client = new Client({ connectionString, connectionTimeoutMillis: 3000, query_timeout: 3000 });
  try {
    await client.connect();
    await client.query("select 1");
  } finally {
    await client.end().catch(() => {});
  }
}

/** Strip anything that could carry a credential from an error message. */
function scrub(err: unknown, secrets: (string | undefined)[]): string {
  const e = err as { code?: string; message?: string };
  let msg = String(e?.message ?? err ?? "unknown error");
  for (const s of secrets) if (s) msg = msg.split(s).join("<redacted>");
  msg = msg.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "<url>");
  return (e?.code ? `${e.code}: ` : "") + msg.slice(0, 160);
}

function setOrUnset(raw: string | undefined): string {
  const v = raw?.trim();
  return v ? `set (${v.length} chars)` : "unset";
}

export async function runDoctor(env: Env = process.env, deps: DoctorDeps = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);
  const { values: cfg, issues } = loadEnvConfig(env);
  const exists = deps.fileExists ?? existsSync;

  // Node
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const major = Number(nodeVersion.split(".")[0]);
  add(major >= 22
    ? { id: "node", status: "pass", summary: `Node ${nodeVersion}` }
    : { id: "node", status: "fail", summary: `Node ${nodeVersion} is older than 22`, fix: "Install Node 22 or newer." });

  // Config values
  for (const issue of issues) {
    add({
      id: `config:${issue.name}`,
      status: issue.level === "error" ? "fail" : "warn",
      summary: `${issue.name}: ${issue.message}`,
      fix: issue.level === "error" ? `Fix or unset ${issue.name} (see docs/CONFIG.md).` : `Rename ${issue.name} as noted.`,
    });
  }
  if (!issues.length) add({ id: "config", status: "pass", summary: "All set variables are valid" });

  await checkBrowser(cfg, deps, exists, add);
  await checkDatabase(cfg, env, deps, add);
  checkLlm(cfg, env, add);
  checkAuth(cfg, env, add);
  checkHosts(cfg, add);
  checkEgress(cfg, add);
  checkBridge(cfg, env, add);

  return { ok: !checks.some((c) => c.status === "fail"), checks };
}

async function checkBrowser(cfg: EnvConfig, deps: DoctorDeps, exists: (p: string) => boolean, add: (c: DoctorCheck) => void) {
  if (cfg.HYPERCRAWL_BROWSER_CDP) {
    add({ id: "browser", status: "pass", summary: "Attaching to an existing browser over CDP (HYPERCRAWL_BROWSER_CDP)" });
    return;
  }
  const engine = cfg.HYPERCRAWL_BACKEND;
  const override = engine === "puppeteer" ? cfg.PUPPETEER_EXECUTABLE_PATH : undefined;
  let path: string | null = override ?? null;
  if (!path) {
    try {
      path = await (deps.browserPath ?? defaultBrowserPath)(engine);
    } catch {
      path = null;
    }
  }
  if (path && exists(path)) {
    add({ id: "browser", status: "pass", summary: `${engine} Chromium found (${path})` });
  } else {
    add({
      id: "browser",
      status: "fail",
      summary: `${engine} Chromium not found${path ? ` at ${path}` : ""}`,
      fix: engine === "puppeteer"
        ? "Set PUPPETEER_EXECUTABLE_PATH to a Chromium binary, or run `npx puppeteer browsers install chrome`."
        : "Run `npx playwright install chromium`.",
    });
  }
  if (cfg.HYPERCRAWL_BROWSER_NOSANDBOX) {
    add({ id: "browser:sandbox", status: "warn", summary: "Chromium sandbox disabled (HYPERCRAWL_BROWSER_NOSANDBOX)", fix: "Unset it unless the container lacks user namespaces." });
  }
}

async function checkDatabase(cfg: EnvConfig, env: Env, deps: DoctorDeps, add: (c: DoctorCheck) => void) {
  const url = cfg.DATABASE_URL;
  if (!url) {
    add({
      id: "db",
      status: cfg.HYPERCRAWL_RUNS_ENABLED || cfg.HYPERCRAWL_OAUTH_ENABLED ? "fail" : "warn",
      summary: "DATABASE_URL unset: API keys, OAuth, saved sessions, account pool and runs are unavailable",
      fix: "Set DATABASE_URL to a Postgres connection string (only needed for those features).",
    });
    return;
  }
  try {
    await (deps.probeDb ?? defaultProbeDb)(url);
    add({ id: "db", status: "pass", summary: "DATABASE_URL reachable" });
  } catch (err) {
    add({
      id: "db",
      status: "fail",
      summary: `DATABASE_URL unreachable (${scrub(err, [url, env.DATABASE_URL])})`,
      fix: "Check the host, port, credentials and TLS settings in DATABASE_URL, and that Postgres is running.",
    });
  }
  if (!cfg.APP_DATABASE_URL) {
    add({
      id: "db:app-role",
      status: cfg.HYPERCRAWL_RUNS_ENABLED ? "fail" : "warn",
      summary: "APP_DATABASE_URL unset (row-level-security app role)",
      fix: "Set APP_DATABASE_URL to the app-role connection string; run workers require it.",
    });
  }
  if (!cfg.SESSION_ENC_KEY) {
    add({ id: "db:session-key", status: "warn", summary: "SESSION_ENC_KEY unset: saved sessions and account secrets cannot be encrypted", fix: "Set SESSION_ENC_KEY to 32 random bytes (`openssl rand -hex 32`)." });
  }
}

function checkLlm(cfg: EnvConfig, env: Env, add: (c: DoctorCheck) => void) {
  // The LLM rungs (agent, generate, SoM/vision tiers) are opt-in: a credential alone
  // no longer turns them on, so say so rather than reporting the key as ready.
  if (!llmEnabled(env)) {
    const configured = Boolean(cfg.ANTHROPIC_API_KEY || cfg.HERMES_LLM_URL || env.HYPERCRAWL_LLM_PROVIDER ||
      env.HYPERCRAWL_VISION_PROVIDER);
    add(configured
      ? { id: "llm", status: "warn", summary: "A model is configured but HYPERCRAWL_LLM is off: agent and generate are disabled",
          fix: "Set HYPERCRAWL_LLM=1 to use the configured model, or unset the model settings." }
      : { id: "llm", status: "pass", summary: "LLM rungs off (HYPERCRAWL_LLM unset): crawl, extract and apply run without a model" });
    return;
  }
  const provider = cfg.HYPERCRAWL_LLM_PROVIDER;
  if (provider === "cursor") {
    const ok = Boolean(cfg.HYPERCRAWL_CURSOR_BIN && cfg.CURSOR_API_KEY);
    add(ok
      ? { id: "llm", status: "pass", summary: `Provider cursor (CURSOR_API_KEY ${setOrUnset(env.CURSOR_API_KEY)})` }
      : { id: "llm", status: "fail", summary: "Provider cursor needs HYPERCRAWL_CURSOR_BIN and CURSOR_API_KEY", fix: "Set both, or choose another HYPERCRAWL_LLM_PROVIDER." });
    return;
  }
  if (provider === "hermes" || provider === "auto") {
    if (!cfg.HERMES_LLM_URL) {
      add({
        id: "llm",
        status: provider === "hermes" ? "fail" : "warn",
        summary: `Provider ${provider} without HERMES_LLM_URL${provider === "auto" ? ": falls back to Anthropic" : ""}`,
        fix: "Set HERMES_LLM_URL (and HERMES_LLM_TOKEN), or set HYPERCRAWL_LLM_PROVIDER=anthropic.",
      });
    } else {
      add({ id: "llm", status: "pass", summary: `Provider ${provider} (HERMES_LLM_TOKEN ${setOrUnset(env.HERMES_LLM_TOKEN)})` });
    }
    if (provider === "hermes") return;
  }
  if (cfg.ANTHROPIC_API_KEY) {
    add({ id: "llm:anthropic", status: "pass", summary: `ANTHROPIC_API_KEY ${setOrUnset(env.ANTHROPIC_API_KEY)}` });
  } else {
    add({ id: "llm:anthropic", status: "warn", summary: "ANTHROPIC_API_KEY unset: tool generation and agent tiers are unavailable", fix: "Set ANTHROPIC_API_KEY, or configure HERMES_LLM_URL with HYPERCRAWL_LLM_PROVIDER=hermes (HYPERCRAWL_LLM=1 is already set)." });
  }
}

function checkAuth(cfg: EnvConfig, env: Env, add: (c: DoctorCheck) => void) {
  const remote = !isLoopback(cfg.HYPERCRAWL_HTTP_HOST);
  const modes: string[] = [];
  if (cfg.DATABASE_URL) modes.push("API keys");
  if (cfg.HYPERCRAWL_OAUTH_ENABLED) modes.push("OAuth");
  if (cfg.HYPERCRAWL_MCP_TOKEN) modes.push("shared MCP token");
  if (cfg.HYPERCRAWL_AUTH_DISABLED) modes.push("disabled for loopback");

  if (cfg.HYPERCRAWL_OAUTH_ENABLED) {
    const missing = [
      !cfg.HYPERCRAWL_PUBLIC_URL && "HYPERCRAWL_PUBLIC_URL",
      !cfg.HYPERCRAWL_OAUTH_SECRET && "HYPERCRAWL_OAUTH_SECRET (32+ chars)",
      !cfg.DATABASE_URL && "DATABASE_URL",
    ].filter(Boolean);
    if (missing.length) {
      add({ id: "auth:oauth", status: "fail", summary: `OAuth enabled but missing ${missing.join(", ")}`, fix: "Set the missing variables or unset HYPERCRAWL_OAUTH_ENABLED; serve refuses to start otherwise." });
    }
  }
  if (cfg.HYPERCRAWL_MCP_TOKEN && cfg.HYPERCRAWL_MCP_TOKEN.length < 24) {
    add({ id: "auth:mcp-token", status: "warn", summary: `HYPERCRAWL_MCP_TOKEN is short (${setOrUnset(env.HYPERCRAWL_MCP_TOKEN)})`, fix: "Use at least 24 random characters (`openssl rand -hex 24`)." });
  }
  const credentialed = modes.filter((m) => m !== "disabled for loopback");
  if (remote && !credentialed.length) {
    add({ id: "auth", status: "fail", summary: `HTTP bound to ${cfg.HYPERCRAWL_HTTP_HOST} with no credential configured: remote callers are all rejected`, fix: "Set HYPERCRAWL_MCP_TOKEN, enable OAuth, or configure DATABASE_URL and create API keys." });
  } else if (remote && cfg.HYPERCRAWL_AUTH_DISABLED) {
    add({ id: "auth", status: "warn", summary: `Auth mode: ${modes.join(", ")}; HYPERCRAWL_AUTH_DISABLED has no effect for remote peers`, fix: "Unset HYPERCRAWL_AUTH_DISABLED on a server bound to a public interface." });
  } else {
    add({ id: "auth", status: "pass", summary: `Auth mode: ${modes.length ? modes.join(", ") : "loopback only, no credentials"}` });
  }
}

function checkHosts(cfg: EnvConfig, add: (c: DoctorCheck) => void) {
  const remote = !isLoopback(cfg.HYPERCRAWL_HTTP_HOST);
  if (cfg.HYPERCRAWL_ALLOWED_HOSTS.includes("*")) {
    add({ id: "hosts", status: "warn", summary: "HYPERCRAWL_ALLOWED_HOSTS=* disables the Host header check", fix: "List the real hostnames instead, or set HYPERCRAWL_PUBLIC_URL." });
  } else if (remote && !cfg.HYPERCRAWL_PUBLIC_URL && !cfg.HYPERCRAWL_ALLOWED_HOSTS.length) {
    add({ id: "hosts", status: "warn", summary: "Bound to a non-loopback interface but no public host is allowed: remote requests get 421", fix: "Set HYPERCRAWL_PUBLIC_URL (or HYPERCRAWL_ALLOWED_HOSTS)." });
  } else {
    const allowed = [cfg.HYPERCRAWL_PUBLIC_URL ? new URL(cfg.HYPERCRAWL_PUBLIC_URL).host : undefined, ...cfg.HYPERCRAWL_ALLOWED_HOSTS].filter(Boolean);
    add({ id: "hosts", status: "pass", summary: `Allowed hosts: loopback${allowed.length ? `, ${allowed.join(", ")}` : ""}` });
  }
}

function checkEgress(cfg: EnvConfig, add: (c: DoctorCheck) => void) {
  if (!cfg.HYPERCRAWL_ALLOW_PRIVATE_NETWORK) {
    add({ id: "egress", status: "pass", summary: "Private-network fetches blocked" });
    return;
  }
  const remote = !isLoopback(cfg.HYPERCRAWL_HTTP_HOST);
  add({
    id: "egress",
    status: remote ? "fail" : "warn",
    summary: `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1: fetches may reach private and loopback addresses${remote ? " on a server bound to a public interface" : ""}`,
    fix: "Unset HYPERCRAWL_ALLOW_PRIVATE_NETWORK outside local development.",
  });
}

function checkBridge(cfg: EnvConfig, env: Env, add: (c: DoctorCheck) => void) {
  const remote = !isLoopback(cfg.HYPERCRAWL_WS_HOST);
  if (cfg.HYPERCRAWL_BRIDGE_TOKEN) {
    add({ id: "bridge", status: "pass", summary: `Bridge on ${cfg.HYPERCRAWL_WS_HOST}:${cfg.HYPERCRAWL_WS_PORT}, pairing token ${setOrUnset(env.HYPERCRAWL_BRIDGE_TOKEN)}` });
    return;
  }
  add({
    id: "bridge",
    status: remote ? "fail" : "warn",
    summary: `Bridge on ${cfg.HYPERCRAWL_WS_HOST}:${cfg.HYPERCRAWL_WS_PORT} without HYPERCRAWL_BRIDGE_TOKEN${cfg.HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN ? " and accepting clients without an Origin" : ""}`,
    fix: "Set HYPERCRAWL_BRIDGE_TOKEN and enter it in the extension.",
  });
}

const MARK: Record<CheckStatus, string> = { pass: "PASS", warn: "WARN", fail: "FAIL" };

export function formatDoctor(report: DoctorReport): string {
  const width = Math.max(...report.checks.map((c) => c.id.length), 5);
  const lines = [`${"STATUS".padEnd(6)}  ${"CHECK".padEnd(width)}  DETAIL`];
  for (const c of report.checks) {
    lines.push(`${MARK[c.status].padEnd(6)}  ${c.id.padEnd(width)}  ${c.summary}`);
    if (c.fix && c.status !== "pass") lines.push(`${"".padEnd(6)}  ${"".padEnd(width)}  fix: ${c.fix}`);
  }
  const counts = (s: CheckStatus) => report.checks.filter((c) => c.status === s).length;
  lines.push("", `${counts("pass")} passed, ${counts("warn")} warnings, ${counts("fail")} failed`);
  return lines.join("\n");
}

/** CLI entry: prints the report and returns the exit code. */
export async function doctorCmd(env: Env, opts: { json?: boolean } = {}, deps: DoctorDeps = {}): Promise<{ output: string; exitCode: number }> {
  const report = await runDoctor(env, deps);
  return {
    output: opts.json ? JSON.stringify(report, null, 2) : formatDoctor(report),
    exitCode: report.ok ? 0 : 1,
  };
}
