/**
 * /v1/instagram/accounts: Instagram accounts that act for ONE HyperScale org
 * (design: hyperscale#497, section 4). HyperCrawl holds the session and the
 * proxy; the caller only ever sees ids and health.
 *
 * Every call names the account by id inside the caller's tenant, and must carry
 * `X-HyperScale-Org` matching the org the account was enrolled for. A wrong
 * tenant or a wrong org both answer 404, so neither can learn the id exists.
 * Writes are off unless HYPERCRAWL_INSTAGRAM_ACTIONS=1 (503 ACTIONS_DISABLED).
 */

import type { OrgAccount } from "@hypercrawl/registry";
import { assignAccountProxy, exitCredentials, LoginLimitError, type PinnedAccount } from "./account-proxy.js";
import { LoginPageHttpError, type LoginStatus } from "./guided-login.js";
import type { AccountBrowserResult, AccountVerdict } from "./account-browser.js";
import { healthAfter, igFailure, type IgCode } from "./instagram-web.js";
import { harvestFollowersPage, parseFollowersBody } from "./instagram-followers.js";
import { parseTarget, readStories } from "./instagram-stories.js";
import { parseFriendshipBody, readFriendships } from "./instagram-friendship-status.js";
import { parseRepliesBody, readReplies } from "./instagram-replies.js";
import { handleAction, type ActionDeps } from "./instagram-actions.js";
import type { RestRequest, RestResponse } from "./rest-facade.js";

type Env = Record<string, string | undefined>;
export type InstagramVerificationResult = AccountBrowserResult<boolean> | { ok: false; code: IgCode; retryAfterSec?: number };

export interface OrgAccountStoreLike {
  enroll(input: {
    tenantId: string; platform: string; label: string; externalOrgId: string; proxyUrl: string; proxyGeo?: Record<string, string> | null;
  }): Promise<OrgAccount>;
  get(tenantId: string, id: string): Promise<OrgAccount | null>;
  remove(tenantId: string, id: string): Promise<number>;
  /** Every exit already pinned in the tenant, so a new account gets its own. */
  listPins(tenantId: string): Promise<PinnedAccount[]>;
}

/** The slice of GuidedLoginStore these routes use. */
export interface AccountLogin {
  start(input: { platform: string; label: string; tenantId: string; accountId: string }): Promise<{ loginId: string; liveUrl: string; expiresAt: string }>;
  statusFor(loginId: string, tenantId: string): LoginStatus | undefined;
}



export interface InstagramAccountDeps {
  store: OrgAccountStoreLike;
  env: Env;
  tenantId: () => string;
  /** Guided login on this server; absent (stdio, tests) -> 503. */
  login?: AccountLogin;
  /**
   * Prove the authenticated account identity through its
   * own exit, under its lock (withAccountBrowser). Writes health back itself.
   */
  verify?: (tenantId: string, accountId: string) => Promise<InstagramVerificationResult>;
  /** Idempotent actions (instagram-actions.ts); absent -> 503. */
  actions?: ActionDeps;
  /** Run one op as the account (withAccountBrowser over its seams); absent -> 503. */
  browse?: <T>(
    tenantId: string, accountId: string, op: (page: unknown) => Promise<T>, classify: (value: T) => AccountVerdict,
  ) => Promise<AccountBrowserResult<T>>;
}

/**
 * Run a read as the account and answer with the design's envelope (4.1): the
 * op's own result or `{ ok: false, code, retryable }`, plus the account's
 * health and cooldown after the call. Busy is 409; a crashed browser or a dead
 * exit is PROXY_ERROR, never an empty result.
 */
async function asAccount(
  deps: InstagramAccountDeps, tenantId: string, account: OrgAccount,
  op: (page: unknown) => Promise<{ ok: true } | { ok: false; code: string }>,
): Promise<RestResponse> {
  if (!deps.browse) return fail(503, "Instagram reads are unavailable on this server");
  let result: { ok: true } | { ok: false; code: string; retryAfterSec?: number };
  try {
    const r = await deps.browse(tenantId, account.id, op, (v) => healthAfter(v.ok ? undefined : v.code));
    if (!r.ok && r.code === "ACCOUNT_BUSY") return { status: 409, json: { error: "this account is busy or awaiting its next request slot", code: "ACCOUNT_BUSY", ...(r.retryAfterSec ? { retryAfterSec: r.retryAfterSec } : {}) } };
    if (!r.ok && r.code === "ACCOUNT_NOT_FOUND") return fail(404, "no such account");
    result = r.ok ? r.value : { ok: false, code: r.code, ...(r.retryAfterSec ? { retryAfterSec: r.retryAfterSec } : {}) };
  } catch (err) {
    console.error(`instagram account ${account.id}: browser failed`, err);
    result = { ok: false, code: "PROXY_ERROR" };
  }
  const after = (await deps.store.get(tenantId, account.id)) ?? account;
  const state = { health: after.health, cooldownUntil: after.cooldownUntil ? new Date(after.cooldownUntil).toISOString() : null };
  if (result.ok) return { status: 200, json: { ...result, account: state } };
  const cooling = result.code === "RATE_LIMITED" && after.cooldownUntil ? Math.ceil((after.cooldownUntil - Date.now()) / 1000) : undefined;
  return { status: 200, json: { ...igFailure(result.code, result.retryAfterSec ?? cooling), account: state } };
}

const PREFIX = "/v1/instagram/accounts";
const RECEIPTS = "/v1/instagram/actions/";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const GEO = /^[A-Za-z][A-Za-z ._-]{0,39}$/;

const fail = (status: number, error: string, code?: string): RestResponse =>
  ({ status, json: { error, ...(code ? { code } : {}) } });

/**
 * POST /v1/instagram/accounts/:id/proxy hands out the exit's credentials, so the
 * façade lets only a key that names `instagram_proxy_read` reach it.
 */
export function isInstagramProxyPath(path: string): boolean {
  return /^\/v1\/instagram\/accounts\/[^/]+\/proxy$/.test(path);
}

/** True when this path belongs to this module. */
export function isInstagramAccountsPath(path: string): boolean {
  return path === PREFIX || path.startsWith(`${PREFIX}/`) || path.startsWith(RECEIPTS);
}

/** Fill `{country}`, `{region}`, `{city}` in a sticky exit; null geo when it has none. */
function applyGeo(proxyUrl: string, geo: Record<string, string>): { proxyUrl: string; proxyGeo: Record<string, string> | null } {
  if (!/\{(country|region|city)\}/.test(proxyUrl)) return { proxyUrl, proxyGeo: null };
  const used: Record<string, string> = {};
  const filled = proxyUrl.replace(/\{(country|region|city)\}/g, (_m, part: string) => {
    const value = geo[part];
    if (!value) throw new Error(`geo.${part} is required by the configured proxy`);
    return (used[part] = value.toLowerCase().replace(/[^a-z0-9]/g, ""));
  });
  return { proxyUrl: filled, proxyGeo: used };
}

function view(a: OrgAccount): Record<string, unknown> {
  return {
    accountId: a.id,
    health: a.health,
    igUserId: a.platformUserId ?? null,
    username: a.platformUsername ?? null,
    lastOkAt: a.lastOkAt ? new Date(a.lastOkAt).toISOString() : null,
    cooldownUntil: a.cooldownUntil ? new Date(a.cooldownUntil).toISOString() : null,
    proxyGeo: a.proxyGeo ?? null,
  };
}

export async function handleInstagramAccounts(req: RestRequest, deps: InstagramAccountDeps): Promise<RestResponse> {
  const org = req.headers["x-hyperscale-org"];
  if (typeof org !== "string" || !ID.test(org)) return fail(400, "X-HyperScale-Org header is required");
  // Optional deployment scope, checked before any account or receipt access. An
  // explicit but empty/malformed value must not silently enable every caller.
  const configured = deps.env.HYPERCRAWL_INSTAGRAM_ORG_IDS;
  if (configured !== undefined) {
    const allowed = configured.split(",").map((id) => id.trim());
    if (allowed.length === 0 || allowed.some((id) => !ID.test(id))) {
      return fail(503, "Instagram organization allowlist is invalid", "ORG_ALLOWLIST_INVALID");
    }
    if (!allowed.includes(org)) return fail(403, "Instagram is not enabled for this organization", "ORG_NOT_ENABLED");
  }
  if (req.method === "POST" && deps.env.HYPERCRAWL_INSTAGRAM_ACTIONS !== "1") {
    return fail(503, "Instagram actions are turned off on this server", "ACTIONS_DISABLED");
  }
  const tenantId = deps.tenantId();

  if (req.path === PREFIX && req.method === "POST") {
    const body = (req.body ?? {}) as { externalOrgId?: unknown; externalRef?: unknown; geo?: Record<string, unknown> };
    if (body.externalOrgId !== org) return fail(400, "externalOrgId must match the X-HyperScale-Org header");
    if (typeof body.externalRef !== "string" || !ID.test(body.externalRef)) {
      return fail(400, "externalRef must be 1-64 letters, digits, '_' or '-'");
    }
    const geo: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.geo ?? {})) {
      if (!["country", "region", "city"].includes(k) || typeof v !== "string" || !GEO.test(v)) {
        return fail(400, "geo takes country, region and city as short strings");
      }
      geo[k] = v;
    }
    const label = `hs:${org}:${body.externalRef}`;
    let pinned: ReturnType<typeof applyGeo>;
    try {
      const exit = assignAccountProxy({
        env: deps.env, tenantId, platform: "instagram", label, existing: await deps.store.listPins(tenantId),
      });
      pinned = applyGeo(exit, geo);
    } catch (err) {
      return fail(err instanceof Error && err.message.startsWith("geo.") ? 400 : 503, (err as Error).message, "PROXY_ERROR");
    }
    const account = await deps.store.enroll({ tenantId, platform: "instagram", label, externalOrgId: org, proxyUrl: pinned.proxyUrl, proxyGeo: pinned.proxyGeo });
    return { status: 200, json: { accountId: account.id, proxyGeo: pinned.proxyGeo, health: account.health } };
  }

  if (req.path.startsWith(RECEIPTS) && req.method === "GET") {
    // A stored action response, readable only through its own account's org.
    const receipt = await deps.actions?.receipts.get(tenantId, decodeURIComponent(req.path.slice(RECEIPTS.length)));
    const owner = receipt ? await deps.store.get(tenantId, receipt.accountId) : null;
    if (!receipt || owner?.externalOrgId !== org) return fail(404, "no such action");
    return { status: 200, json: receipt.status === "pending" ? { status: "pending" } : receipt.response };
  }
  if (!req.path.startsWith(`${PREFIX}/`)) return fail(404, `no route for ${req.method} ${req.path}`);
  const [id, ...rest] = req.path.slice(PREFIX.length + 1).split("/");
  const account = id ? await deps.store.get(tenantId, id) : null;
  if (!account || account.externalOrgId !== org || account.platform !== "instagram") return fail(404, "no such account");
  if (rest.length === 0 && req.method === "GET") return { status: 200, json: view(account) };
  if (rest.length === 0 && req.method === "DELETE") {
    await deps.store.remove(tenantId, account.id);
    return { status: 200, json: { deleted: true } };
  }
  if (rest[0] === "login" && rest.length === 1 && req.method === "POST") {
    // The person types the password into Instagram's own page in the live view.
    // A request that carries one is refused without echoing it.
    if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
      return fail(400, "login takes no body; HyperCrawl never accepts an Instagram password");
    }
    if (!deps.login) return fail(503, "guided login runs only on the HTTP serve process", "LOGIN_UNAVAILABLE");
    try {
      const started = await deps.login.start({ platform: "instagram", label: account.label, tenantId, accountId: account.id });
      return { status: 200, json: { loginId: started.loginId, loginUrl: started.liveUrl, expiresAt: started.expiresAt } };
    } catch (err) {
      if (err instanceof LoginPageHttpError) {
        return { status: err.status === 429 ? 429 : 502, json: {
          ok: false, code: err.status === 429 ? "RATE_LIMITED" : "UNREADABLE", retryable: false,
          error: err.status === 429 ? "Instagram temporarily limited the login page; wait before starting another login" : "The Instagram login page is unavailable",
          ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}),
        } };
      }
      if (err instanceof LoginLimitError) return fail(429, err.message, "LOGIN_LIMITED");
      console.error("instagram login: start failed", err);
      return fail(503, "the login page could not be opened", "LOGIN_UNAVAILABLE");
    }
  }
  if (rest[0] === "login" && rest.length === 2 && req.method === "GET") {
    const status = deps.login?.statusFor(rest[1]!, tenantId);
    if (!status || status.accountId !== account.id || status.label !== account.label) return fail(404, "no such login");
    return { status: 200, json: { state: status.state, detail: status.detail ?? null, expiresAt: status.expiresAt } };
  }
  if (rest[0] === "proxy" && rest.length === 1 && req.method === "POST") {
    // HyperScale connects Unipile's Instagram session through this same exit,
    // so the account is seen from one IP (design 3.3). The answer carries the
    // password: nothing here logs it, and a bad exit is refused without echoing it.
    const exit = account.proxyUrl ? exitCredentials(account.proxyUrl) : null;
    if (!exit) return fail(503, "this account has no usable pinned exit", "PROXY_ERROR");
    return { status: 200, json: exit };
  }
  if (rest[0] === "followers" && rest.length === 1 && req.method === "POST") {
    const parsed = parseFollowersBody(req.body);
    if (typeof parsed === "string") return fail(400, parsed, "BAD_REQUEST");
    return asAccount(deps, tenantId, account, (page) => harvestFollowersPage(page, parsed));
  }
  if (rest[0] === "stories" && rest.length === 1 && req.method === "POST") {
    const target = parseTarget(req.body);
    if (typeof target === "string") return fail(400, target, "BAD_REQUEST");
    return asAccount(deps, tenantId, account, (page) => readStories(page, target));
  }
  if (rest[0] === "friendships" && rest.length === 1 && req.method === "POST") {
    const ids = parseFriendshipBody(req.body);
    if (typeof ids === "string") return fail(400, ids, "BAD_REQUEST");
    return asAccount(deps, tenantId, account, (page) => readFriendships(page, ids));
  }
  if (rest[0] === "replies" && rest.length === 1 && req.method === "POST") {
    const ids = parseRepliesBody(req.body);
    if (typeof ids === "string") return fail(400, ids, "BAD_REQUEST");
    return asAccount(deps, tenantId, account, (page) => readReplies(page, ids));
  }
  if (rest[0] === "actions" && rest.length === 1 && req.method === "POST") {
    if (!deps.actions) return fail(503, "Instagram actions are unavailable on this server");
    return handleAction(req, account, tenantId, deps.env, deps.actions);
  }
  if (rest[0] === "verify" && rest.length === 1 && req.method === "POST") {
    if (!deps.verify) return fail(503, "account verify is unavailable on this server");
    const out = await deps.verify(tenantId, account.id);
    if (!out.ok && out.code === "ACCOUNT_BUSY") return { status: 409, json: { error: "this account is busy or awaiting its next request slot", code: "ACCOUNT_BUSY", ...(out.retryAfterSec ? { retryAfterSec: out.retryAfterSec } : {}) } };
    const after = await deps.store.get(tenantId, account.id);
    const health = after?.health ?? account.health;
    if (!out.ok) {
      const retryAfterSec = out.retryAfterSec ?? (out.code === "RATE_LIMITED" && after?.cooldownUntil
        ? Math.max(1, Math.ceil((after.cooldownUntil - Date.now()) / 1000)) : undefined);
      return { status: 200, json: { ok: false, code: out.code, ...(retryAfterSec ? { retryAfterSec } : {}), health } };
    }
    if (!out.value) return { status: 200, json: { ok: false, code: "UNREADABLE", health } };
    return { status: 200, json: { ok: out.value, health, igUserId: after?.platformUserId ?? null, username: after?.platformUsername ?? null } };
  }
  return fail(404, `no route for ${req.method} ${req.path}`);
}
