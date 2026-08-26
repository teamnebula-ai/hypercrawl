/**
 * Capability reporting: which optional subsystems this process actually armed.
 *
 * Every capability below is OPT-IN and fails SOFT. A missing env var does not
 * throw and does not warn — the seam returns undefined, the escalation rung is
 * skipped, the solver stays dormant. That is deliberate (an unconfigured rung
 * must not break a crawl), but it means a half-configured deployment looks
 * healthy: the process starts, `/v1/health` answers `{"ok":true}`, and the
 * capability is simply never exercised.
 *
 * Two live deployments drifted into opposite halves of one configuration
 * because of exactly that. The SRC host (Hetzner) had `HYPERCRAWL_PROXIES`
 * with a 19-lease rotation pool but no `HYPERCRAWL_NATIVE_PROXY`, so the
 * native capture seams returned undefined and Instagram discovery fell back to
 * a datacenter IP that Instagram authwalls. The GCP host had the mirror image:
 * `HYPERCRAWL_NATIVE_PROXY` set, no rotation pool, so the general crawl
 * waterfall had no exits to rotate over. Both processes reported healthy for
 * weeks. Neither operator could see the missing half, because nothing ever
 * said which half was armed.
 *
 * This module turns that invisible state into one line at startup. It is pure
 * (env in, report out) and lives in `shared` so the CLI, the MCP server, and
 * `doctor` can all render the same truth without importing each other.
 *
 * SECRECY: a report row records only whether a value is SET and, for the
 * rotation pool, how many members it has. It never carries a proxy URL, a
 * token, a key, or a connection string — the report is printed to logs and
 * returned by an ops tool, so it must stay safe to paste into a ticket.
 */

type Env = Record<string, string | undefined>;

/** A capability is armed (usable), inert (opt-in and unconfigured), or relaxed. */
export type CapabilityState = "armed" | "inert";

export interface Capability {
  /** Stable machine-readable id, safe to grep for in logs. */
  id: string;
  /** Whether the subsystem can actually run in this process. */
  state: CapabilityState;
  /**
   * Env keys that arm this capability, in the precedence order the consuming
   * code checks them. Printed when inert so the operator knows what to set.
   */
  armedBy: readonly string[];
  /** Non-sensitive detail (a count, a mode name). Never a secret value. */
  detail?: string;
}

export interface CapabilityReport {
  capabilities: readonly Capability[];
}

/** True when an env var is present and not just whitespace. */
function isSet(env: Env, key: string): boolean {
  return Boolean(env[key]?.trim());
}

/** First key in `keys` that is set, else undefined. Mirrors config.ts's `pick`. */
function firstSet(env: Env, keys: readonly string[]): string | undefined {
  return keys.find((k) => isSet(env, k));
}

/**
 * Count configured rotation-pool members WITHOUT retaining any of them.
 *
 * Mirrors `core`'s `envProxyPoolUrls` precedence (an explicit `HYPERCRAWL_PROXIES`
 * list wins over a `HYPERCRAWL_PROXY_TEMPLATE` expansion) but returns only the
 * arity, because the members are credentialed residential URLs. Duplicated here
 * rather than imported: `shared` is a leaf package that `core` depends on, so
 * importing core would invert the dependency and create a cycle. The two must
 * stay in step — `capabilities.test.ts` pins the precedence this relies on.
 */
function rotationPoolSize(env: Env): number {
  const list = env.HYPERCRAWL_PROXIES?.trim();
  if (list) return list.split(",").filter((s) => s.trim()).length;
  if (!isSet(env, "HYPERCRAWL_PROXY_TEMPLATE")) return 0;
  const raw = Number(env.HYPERCRAWL_PROXY_POOL_SIZE ?? 10);
  // Same finiteness policy as config.ts's pickNum: a malformed size falls back
  // to the documented default rather than reporting NaN members.
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10;
}

function cap(
  id: string,
  armed: boolean,
  armedBy: readonly string[],
  detail?: string,
): Capability {
  return { id, state: armed ? "armed" : "inert", armedBy, ...(detail ? { detail } : {}) };
}

/**
 * Resolve which optional capabilities this environment arms.
 *
 * Reports the five seams that fail soft and silently, plus the browser sandbox
 * flag — the other half of the SRC outage, where Ubuntu 24.04's AppArmor
 * restriction on unprivileged user namespaces kills Chromium with "No usable
 * sandbox!" unless `HYPERCRAWL_BROWSER_NOSANDBOX` is set.
 */
export function resolveCapabilities(env: Env = process.env): CapabilityReport {
  const poolSize = rotationPoolSize(env);

  // Native capture launches a browser through an explicit native proxy. With
  // none configured the seam returns undefined and the caller silently falls
  // back to its bridge/signed path — the SRC Instagram failure.
  const nativeKeys = ["HYPERCRAWL_NATIVE_PROXY", "HYPERCRAWL_PROXY"] as const;
  const nativeKey = firstSet(env, nativeKeys);

  return {
    capabilities: [
      cap("native-capture", Boolean(nativeKey), nativeKeys, nativeKey ? `via ${nativeKey}` : undefined),
      cap(
        "rotation-pool",
        poolSize > 0,
        ["HYPERCRAWL_PROXIES", "HYPERCRAWL_PROXY_TEMPLATE"],
        poolSize > 0 ? `${poolSize} exit${poolSize === 1 ? "" : "s"}` : undefined,
      ),
      cap("captcha-solver", isSet(env, "HYPERCRAWL_CAPTCHA_API_KEY"), ["HYPERCRAWL_CAPTCHA_API_KEY"]),
      cap("residential-escalation", isSet(env, "HYPERCRAWL_RESIDENTIAL_PROXY"), ["HYPERCRAWL_RESIDENTIAL_PROXY"]),
      // The registry backs pooled accounts, API keys and stored sessions. With
      // no DATABASE_URL the REST facade cannot resolve a bearer key to a tenant
      // and authed routes fail closed.
      cap("account-pool", isSet(env, "DATABASE_URL"), ["DATABASE_URL"]),
      cap(
        "browser-sandbox-relaxed",
        isSet(env, "HYPERCRAWL_BROWSER_NOSANDBOX"),
        ["HYPERCRAWL_BROWSER_NOSANDBOX"],
        isSet(env, "HYPERCRAWL_BROWSER_NOSANDBOX") ? "--no-sandbox" : undefined,
      ),
    ],
  };
}

/**
 * Render the report as log lines: one summary line naming what is armed and
 * what is inert, then one hint line per inert capability naming the env keys
 * that would arm it.
 *
 * The summary comes first and fits on one line on purpose — it is the line an
 * operator sees in `journalctl -u hypercrawl` right under "listening on", and
 * comparing two hosts should be a diff of one line each.
 */
export function formatCapabilities(report: CapabilityReport): string[] {
  const armed = report.capabilities.filter((c) => c.state === "armed");
  const inert = report.capabilities.filter((c) => c.state === "inert");
  const label = (c: Capability) => (c.detail ? `${c.id} (${c.detail})` : c.id);

  const lines = [
    `capabilities armed: ${armed.length ? armed.map(label).join(", ") : "none"}`,
    `capabilities inert: ${inert.length ? inert.map((c) => c.id).join(", ") : "none"}`,
  ];
  for (const c of inert) {
    lines.push(`  ${c.id} is inert; set ${c.armedBy.join(" or ")} to arm it`);
  }
  return lines;
}
