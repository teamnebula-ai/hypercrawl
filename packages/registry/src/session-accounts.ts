/**
 * Which account a saved login belongs to, and whether it is signed in at all.
 *
 * Sessions used to be one row per (tenant, domain). A second teammate saving
 * their x.com login replaced the first, and a save from a browser that had been
 * logged out replaced a working login with signed-out cookies. Either way the
 * good cookies were gone.
 *
 * For the sites below we can read the account id straight from the cookies, so
 * each account gets its own row and saves for different accounts sit side by
 * side. A save with no auth cookie is refused before it reaches the store.
 * Other sites keep one row per domain (account "").
 */

import { normalizeHost } from "./session-domains.js";

interface CookieLike {
  name?: unknown;
  value?: unknown;
}

interface AccountRule {
  /** Every one of these must be present and non-empty, or the save is signed out. */
  auth: string[];
  /** The cookie holding the account id. */
  id: string;
  /** Turn the id cookie's value into a stable account id. */
  parse?: (value: string) => string;
  /** A final URL path that means the site sent us to its login page. */
  loginPath: RegExp;
}

const X: AccountRule = {
  auth: ["auth_token"],
  id: "twid",
  // twid is `u=123` URL-encoded, often wrapped in quotes.
  parse: (v) => decodeURIComponent(v.replace(/^"|"$/g, "")).replace(/^u=/, ""),
  loginPath: /^\/(i\/flow\/login|login)(\/|$)/,
};

const RULES: Record<string, AccountRule> = {
  "x.com": X,
  "twitter.com": X,
  "instagram.com": { auth: ["sessionid"], id: "ds_user_id", loginPath: /^\/accounts\/login(\/|$)/ },
  "facebook.com": { auth: ["c_user", "xs"], id: "c_user", loginPath: /^\/login(\.php)?(\/|$)/ },
  "tiktok.com": { auth: ["sessionid"], id: "uid_tt", loginPath: /^\/login(\/|$)/ },
};

function ruleFor(domain: string): AccountRule | undefined {
  const host = normalizeHost(domain);
  for (const [site, rule] of Object.entries(RULES)) {
    if (host === site || host.endsWith(`.${site}`)) return rule;
  }
  return undefined;
}

function cookieValue(cookies: readonly unknown[], name: string): string {
  for (const c of cookies as CookieLike[]) {
    if (c && c.name === name && typeof c.value === "string" && c.value.length > 0) return c.value;
  }
  return "";
}

export type SessionAccount =
  /** A known site, signed in: `account` is the site's own user id. */
  | { known: true; signedIn: true; account: string }
  /** A known site, but the auth cookie is missing: a logged-out browser. */
  | { known: true; signedIn: false; missing: string[] }
  /** A site we have no rule for: one session per domain, as before. */
  | { known: false; account: "" };

export function sessionAccount(domain: string, cookies: readonly unknown[]): SessionAccount {
  const rule = ruleFor(domain);
  if (!rule) return { known: false, account: "" };
  const missing = rule.auth.filter((name) => !cookieValue(cookies, name));
  if (missing.length > 0) return { known: true, signedIn: false, missing };
  const raw = cookieValue(cookies, rule.id);
  // Signed in but no id cookie: still keep it, under a fixed key, rather than
  // refuse a working login.
  const account = raw ? (rule.parse ? rule.parse(raw) : raw) : "unknown";
  return { known: true, signedIn: true, account };
}

/**
 * True when a page we opened signed in ended on the site's login page, which
 * means the cookies we loaded no longer work.
 */
export function isLoginWall(finalUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(finalUrl);
  } catch {
    return false;
  }
  const rule = ruleFor(url.hostname);
  return rule ? rule.loginPath.test(url.pathname) : false;
}

/** The refusal shown when a signed-out browser tries to save over a login. */
export function signedOutError(domain: string, missing: string[]): string {
  return (
    `${domain} looks signed out in this browser (no ${missing.join(", ")} cookie). ` +
    `Nothing was saved, and the logins already saved for ${domain} are unchanged. ` +
    `Sign in to ${domain}, then save again.`
  );
}
