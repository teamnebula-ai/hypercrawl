interface Rule {
  allow: boolean;
  pattern: string;
}
interface Group {
  agents: string[];
  rules: Rule[];
}

/** Convert a robots path pattern (only `*` and a trailing `$` are special) to a RegExp. */
function robotsPatternToRe(pattern: string): RegExp {
  let anchoredEnd = false;
  let p = pattern;
  if (p.endsWith("$")) {
    anchoredEnd = true;
    p = p.slice(0, -1);
  }
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + escaped + (anchoredEnd ? "$" : ""));
}

/**
 * Parse a robots.txt document into an `isAllowed(path)` predicate for the given
 * user-agent. Pure — no network. Honors User-agent groups (the longest group token that
 * prefixes the UA wins, else the `*` group), `Allow`/`Disallow` with longest-match
 * precedence (Allow wins ties), an empty `Disallow` as allow-all, and `*`/`$` wildcards.
 * A robots.txt with no applicable group allows everything.
 *
 * The predicate matches against the URL path INCLUDING its query string (per the robots
 * spec), so callers must pass `pathname + search` — a `$`-anchored rule (`/*.pdf$`) then
 * correctly does NOT match `/x.pdf?v=1`, and a query-targeting rule (`/*?`) does.
 */
export function parseRobots(txt: string, userAgent = "*"): (path: string) => boolean {
  const groups: Group[] = [];
  let current: Group | null = null;
  let expectingAgent = false; // true while consecutive User-agent lines build one group
  for (const rawLine of txt.split(/\r?\n/)) {
    const commentStart = rawLine.indexOf("#");
    const line = (commentStart === -1 ? rawLine : rawLine.slice(0, commentStart)).trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (!current || !expectingAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
        expectingAgent = true;
      }
      current.agents.push(value.toLowerCase());
    } else if (field === "allow" || field === "disallow") {
      if (!current) {
        current = { agents: ["*"], rules: [] };
        groups.push(current);
      }
      expectingAgent = false;
      current.rules.push({ allow: field === "allow", pattern: value });
    }
    // other fields (sitemap, crawl-delay, host) are ignored
  }

  const ua = userAgent.toLowerCase();
  let best: Group | undefined;
  let bestLen = -1;
  let star: Group | undefined;
  for (const g of groups) {
    for (const a of g.agents) {
      if (a === "*") {
        star = star ?? g;
      } else if (ua.startsWith(a) && a.length > bestLen) {
        best = g;
        bestLen = a.length;
      }
    }
  }
  const chosen = best ?? star;
  if (!chosen) return () => true;

  const compiled = chosen.rules
    .filter((r) => r.pattern !== "") // empty Disallow => no rule (allow-all)
    .map((r) => ({ allow: r.allow, re: robotsPatternToRe(r.pattern), len: r.pattern.length }));

  return (pathname: string): boolean => {
    let decision = true;
    let matchLen = -1;
    for (const r of compiled) {
      if (!r.re.test(pathname)) continue;
      // Longest matching rule wins; on a tie, Allow beats Disallow.
      if (r.len > matchLen || (r.len === matchLen && r.allow)) {
        matchLen = r.len;
        decision = r.allow;
      }
    }
    return decision;
  };
}
