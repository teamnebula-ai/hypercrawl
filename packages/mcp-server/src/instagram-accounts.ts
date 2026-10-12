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
import { assignAccountProxy, type PinnedAccount } from "./account-proxy.js";
import type { RestRequest, RestResponse } from "./rest-facade.js";

type Env = Record<string, string | undefined>;

export interface OrgAccountStoreLike {
  enroll(input: { tenantId: string; platform: string; label: string; externalOrgId: string; proxyUrl: string }): Promise<OrgAccount>;
  get(tenantId: string, id: string): Promise<OrgAccount | null>;
  remove(tenantId: string, id: string): Promise<number>;
  /** Every exit already pinned in the tenant, so a new account gets its own. */
  listPins(tenantId: string): Promise<PinnedAccount[]>;
}

export interface InstagramAccountDeps {
  store: OrgAccountStoreLike;
  env: Env;
  tenantId: () => string;
}

const PREFIX = "/v1/instagram/accounts";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const GEO = /^[A-Za-z][A-Za-z ._-]{0,39}$/;

const fail = (status: number, error: string, code?: string): RestResponse =>
  ({ status, json: { error, ...(code ? { code } : {}) } });

/** True when this path belongs to this module. */
export function isInstagramAccountsPath(path: string): boolean {
  return path === PREFIX || path.startsWith(`${PREFIX}/`);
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
  };
}

export async function handleInstagramAccounts(req: RestRequest, deps: InstagramAccountDeps): Promise<RestResponse> {
  const org = req.headers["x-hyperscale-org"];
  if (typeof org !== "string" || !ID.test(org)) return fail(400, "X-HyperScale-Org header is required");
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
    const account = await deps.store.enroll({ tenantId, platform: "instagram", label, externalOrgId: org, proxyUrl: pinned.proxyUrl });
    return { status: 200, json: { accountId: account.id, proxyGeo: pinned.proxyGeo, health: account.health } };
  }

  const [id, ...rest] = req.path.slice(PREFIX.length + 1).split("/");
  const account = id ? await deps.store.get(tenantId, id) : null;
  if (!account || account.externalOrgId !== org || account.platform !== "instagram") return fail(404, "no such account");
  if (rest.length === 0 && req.method === "GET") return { status: 200, json: view(account) };
  if (rest.length === 0 && req.method === "DELETE") {
    await deps.store.remove(tenantId, account.id);
    return { status: 200, json: { deleted: true } };
  }
  return fail(404, `no route for ${req.method} ${req.path}`);
}
