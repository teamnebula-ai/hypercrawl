import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiKeyStore, OAuthTokenStore } from "@hypercrawl/registry";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../registry/src/test-helpers.js";
import { createOAuthHandler, loadOAuthConfig } from "./oauth.js";

const PUBLIC = "https://hc.test";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const cfg = { publicUrl: PUBLIC, secret: "s".repeat(32) };
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

async function serve(deps: Parameters<typeof createOAuthHandler>[1]): Promise<{ base: string; server: Server }> {
  const handle = createOAuthHandler(cfg, deps);
  const server = createServer((req, res) => void handle(req, res).then((done) => { if (!done) { res.statusCode = 404; res.end(); } }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}
const readBody = async (req: NodeJS.ReadableStream) => { let s = ""; for await (const c of req) s += c; return s; };
const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const register = (base: string, redirect_uris: string[]) =>
  fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris, client_name: "<Claude>" }) });

describe("loadOAuthConfig", () => {
  it("is off unless enabled, and refuses to start when a required setting is missing", () => {
    expect(loadOAuthConfig({})).toBeUndefined();
    const on = { HYPERCRAWL_OAUTH_ENABLED: "1", DATABASE_URL: "postgres://x", HYPERCRAWL_OAUTH_SECRET: "s".repeat(32) };
    expect(() => loadOAuthConfig(on)).toThrow(/HYPERCRAWL_PUBLIC_URL/);
    expect(() => loadOAuthConfig({ ...on, HYPERCRAWL_PUBLIC_URL: "http://example.com" })).toThrow(/https/);
    expect(() => loadOAuthConfig({ ...on, HYPERCRAWL_PUBLIC_URL: PUBLIC, HYPERCRAWL_OAUTH_SECRET: "short" })).toThrow(/HYPERCRAWL_OAUTH_SECRET/);
    expect(() => loadOAuthConfig({ ...on, HYPERCRAWL_PUBLIC_URL: PUBLIC, DATABASE_URL: "" })).toThrow(/DATABASE_URL/);
    expect(loadOAuthConfig({ ...on, HYPERCRAWL_PUBLIC_URL: `${PUBLIC}/` })).toEqual(cfg);
  });
});

describe("OAuth endpoints without a database", () => {
  let base: string, server: Server;
  beforeAll(async () => ({ base, server } = await serve({ store: {} as never, resolveApiKey: async () => null, readBody })));
  afterAll(() => server.close());

  it("publishes protected-resource and authorization-server metadata", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(await (await fetch(base + path)).json()).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    }
    expect(await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()).toMatchObject({
      issuer: PUBLIC, token_endpoint: `${PUBLIC}/oauth/token`, registration_endpoint: `${PUBLIC}/oauth/register`,
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("registers allowlisted redirects and rejects everything else", async () => {
    for (const ok of [[CLAUDE], ["https://claude.com/api/mcp/auth_callback"], ["http://localhost:53682/callback", "http://127.0.0.1/cb"]]) {
      expect((await register(base, ok)).status).toBe(201);
    }
    for (const bad of [[], ["https://evil.test/cb"], ["https://claude.ai/other"], ["http://localhost.evil.test/cb"], ["https://localhost/cb"], [`${CLAUDE}#x`], ["https://www.cursor.com.evil.test/agents/mcp/oauth/callback"], ["https://cursor.com/other"], ["http://cursor.com/agents/mcp/oauth/callback"], ["https://cursor.com/agents/mcp/oauth/callback?next=https://evil.test"]]) {
      expect(await (await register(base, bad)).json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
  });

  it("refuses a tampered client id and a redirect the client did not register", async () => {
    const { client_id } = await (await register(base, [CLAUDE])).json() as { client_id: string };
    const q = (id: string, redirect: string) => `${base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" })}`;
    expect((await fetch(q(client_id.slice(0, -2) + "xx", CLAUDE), { redirect: "manual" })).status).toBe(400);
    expect((await fetch(q(client_id, "http://localhost:1/cb"), { redirect: "manual" })).status).toBe(400);
    const plain = await fetch(q(client_id, CLAUDE).replace("S256", "plain"), { redirect: "manual" });
    expect(new URL(plain.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });
});

const RUN = hasContainerRuntime();
describe.skipIf(!RUN)("OAuth authorization code flow", () => {
  let env: RegistryTestEnv, base: string, server: Server, apiKey: string, otherKey: string, scoped: string, clientId: string;
  beforeAll(async () => {
    env = await startRegistryTestDb(["A", "B"]);
    const keys = new ApiKeyStore(env.db);
    apiKey = (await keys.create("A", { userId: "user-A", name: "k", permissions: ["mcp"] })).apiKey;
    otherKey = (await keys.create("B", { userId: "user-B", name: "k" })).apiKey;
    scoped = (await keys.create("A", { userId: "user-A", name: "k", permissions: ["crawl"] })).apiKey;
    ({ base, server } = await serve({ store: new OAuthTokenStore(env.db), resolveApiKey: (k) => keys.resolveTenant(k), readBody }));
    clientId = ((await (await register(base, [CLAUDE])).json()) as { client_id: string }).client_id;
  }, 180_000);
  afterAll(async () => { server?.close(); await stopRegistryTestDb(env); });

  async function consent(key: string) {
    const page = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: "S256", state: "st<>", resource: `${PUBLIC}/mcp` })}`);
    const html = await page.text();
    const request = /name="request" value="([^"]+)"/.exec(html)![1]!;
    return { page, html, request, res: await fetch(`${base}/oauth/authorize`, { ...form({ request, api_key: key }), redirect: "manual" }) };
  }
  const token = async (o: Record<string, string>) => fetch(`${base}/oauth/token`, form(o));

  it.each([
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "https://cursor.com/agents/mcp/oauth/callback",
  ])("connects Cursor through its exact callback %s without losing tenant binding", async (redirectUri) => {
    const registration = await register(base, [redirectUri]);
    expect(registration.status).toBe(201);
    const { client_id } = await registration.json() as { client_id: string };
    const page = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", resource: `${PUBLIC}/mcp` })}`);
    const html = await page.text();
    const sources = /form-action\s+([^;]+)/.exec(page.headers.get("content-security-policy")!)![1]!.trim().split(/\s+/);
    expect(sources).toContain("https://cursor.com/agents/mcp/oauth/callback");
    expect(sources).toContain("https://grok.com/dashboard/plugins/mcp");
    expect(sources).not.toContain("*");
    const request = /name="request" value="([^"]+)"/.exec(html)![1]!;
    const consent = await fetch(`${base}/oauth/authorize`, { ...form({ request, api_key: apiKey }), redirect: "manual" });
    const location = new URL(consent.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(redirectUri);
    const exchange = { grant_type: "authorization_code", code: location.searchParams.get("code")!, client_id, redirect_uri: redirectUri, code_verifier: verifier };
    expect((await token({ ...exchange, redirect_uri: CLAUDE })).status).toBe(400);
    const response = await token(exchange);
    expect(response.status).toBe(200);
    const pair = await response.json() as { access_token: string };
    expect((await new OAuthTokenStore(env.db).resolveAccess(pair.access_token, `${PUBLIC}/mcp`))?.tenantId).toBe("A");
  });

  it("renders an escaped, unframeable, uncached consent page", async () => {
    const { page, html } = await consent(apiKey);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(html).toContain("&lt;Claude&gt;");
    expect(html).not.toContain("<Claude>");
  });

  it("issues a code for a valid key and never echoes the key", async () => {
    const { res } = await consent(apiKey);
    expect(res.status).toBe(302);
    const loc = res.headers.get("location")!;
    expect(loc.startsWith(CLAUDE)).toBe(true);
    expect(loc).not.toContain(apiKey);
    expect(new URL(loc).searchParams.get("state")).toBe("st<>");
  });

  it("re-prompts on a bad or under-scoped key, and the consent form is single use", async () => {
    for (const key of ["hc_nope", scoped]) {
      const { res } = await consent(key);
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(body).toContain("not accepted");
      expect(body).not.toContain(key);
    }
    const { request } = await consent(apiKey);
    expect((await fetch(`${base}/oauth/authorize`, { ...form({ request, api_key: apiKey }), redirect: "manual" })).status).toBe(400);
  });

  it("exchanges the code once with PKCE, refreshes, and rejects reuse", async () => {
    const code = new URL((await consent(apiKey)).res.headers.get("location")!).searchParams.get("code")!;
    const exchange = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLAUDE, code_verifier: verifier };
    expect(await (await token({ ...exchange, code_verifier: "w".repeat(43) })).json()).toEqual({ error: "invalid_grant" });
    const ok = await token(exchange);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const pair = await ok.json() as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
    expect(pair).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect((await token(exchange)).status).toBe(400);
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(400);
  });

  it("binds tokens to the key's tenant and revokes on request", async () => {
    const store = new OAuthTokenStore(env.db);
    for (const [key, tenant] of [[apiKey, "A"], [otherKey, "B"]] as const) {
      const code = new URL((await consent(key)).res.headers.get("location")!).searchParams.get("code")!;
      const pair = await (await token({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLAUDE, code_verifier: verifier })).json() as { access_token: string; refresh_token: string };
      expect((await store.resolveAccess(pair.access_token, `${PUBLIC}/mcp`))?.tenantId).toBe(tenant);
      const next = await (await token({ grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: clientId })).json() as { access_token: string };
      expect((await fetch(`${base}/oauth/revoke`, form({ token: next.access_token }))).status).toBe(200);
      expect(await store.resolveAccess(next.access_token, `${PUBLIC}/mcp`)).toBeNull();
    }
  });
});
