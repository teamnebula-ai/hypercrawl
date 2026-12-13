/** Configuration report shared by startup diagnostics and the doctor command.
 * Reports presence and pool cardinality; does not probe providers or credentials.
 * Never retain proxy URLs, tokens, keys or database connection strings.
 */

type Env = Record<string, string | undefined>;

/** Armed means configured; inert means the activation inputs are absent or invalid. */
export type CapabilityState = "armed" | "inert";

export interface Capability {
  /** Stable machine-readable id, safe to grep for in logs. */
  id: string;
  /** Configuration admission, without a runtime health or credential check. */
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
  const template = env.HYPERCRAWL_PROXY_TEMPLATE?.trim();
  if (!template?.includes("{session}")) return 0;
  const size = Math.floor(Number(env.HYPERCRAWL_PROXY_POOL_SIZE ?? 10));
  return Number.isFinite(size) && size >= 1 ? size : 0;
}

function cap(
  id: string,
  armed: boolean,
  armedBy: readonly string[],
  detail?: string,
): Capability {
  return { id, state: armed ? "armed" : "inert", armedBy, ...(detail ? { detail } : {}) };
}

/** Resolve the activation inputs used by the optional subsystems. */
export function resolveCapabilities(env: Env = process.env): CapabilityReport {
  const poolSize = rotationPoolSize(env);
  const nativeKeys = ["HYPERCRAWL_NATIVE_PROXY", "HYPERCRAWL_PROXY", "HYPERCRAWL_PROXIES", "HYPERCRAWL_PROXY_TEMPLATE"] as const;
  const nativeKey = firstSet(env, nativeKeys.slice(0, 2)) ??
    (poolSize > 0 ? (isSet(env, "HYPERCRAWL_PROXIES") ? "HYPERCRAWL_PROXIES" : "HYPERCRAWL_PROXY_TEMPLATE") : undefined);
  // Chromium treats any nonempty flag value as enabled, including "0" or whitespace.
  const relaxedSandbox = Boolean(env.HYPERCRAWL_BROWSER_NOSANDBOX);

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
      // Bright Data Web Unlocker also needs HYPERCRAWL_UNBLOCKER_ZONE; other providers
      // activate on API key alone (see packages/core/src/unblocker.ts).
      cap(
        "managed-unblocker",
        isSet(env, "HYPERCRAWL_UNBLOCKER_API_KEY") &&
          ((env.HYPERCRAWL_UNBLOCKER_PROVIDER || "scrapingbee").toLowerCase() !== "brightdata" ||
            isSet(env, "HYPERCRAWL_UNBLOCKER_ZONE")),
        ["HYPERCRAWL_UNBLOCKER_API_KEY", "HYPERCRAWL_UNBLOCKER_PROVIDER", "HYPERCRAWL_UNBLOCKER_ZONE"],
        isSet(env, "HYPERCRAWL_UNBLOCKER_API_KEY")
          ? `via ${env.HYPERCRAWL_UNBLOCKER_PROVIDER || "scrapingbee"}`
          : undefined,
      ),
      // DATABASE_URL admits account storage; this does not verify its schema or connectivity.
      cap("account-pool", isSet(env, "DATABASE_URL"), ["DATABASE_URL"]),
      cap(
        "browser-sandbox-relaxed",
        relaxedSandbox,
        ["HYPERCRAWL_BROWSER_NOSANDBOX"],
        relaxedSandbox ? "--no-sandbox" : undefined,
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
    lines.push(c.id === "browser-sandbox-relaxed"
      ? "  browser-sandbox-relaxed is inert; Chromium sandbox remains enabled"
      : `  ${c.id} is inert; check ${c.armedBy.join(" or ")} to arm it`);
  }
  return lines;
}
