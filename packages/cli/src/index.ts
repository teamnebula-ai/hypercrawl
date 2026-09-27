#!/usr/bin/env tsx
import { createNebosCredentialHandler, assertBrokerAuthConfiguration } from "./nebos-credentials.js";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fetchRenderedHtml, extractPageData, type FetchOptions } from "@hypercrawl/core";
import { loadConfig } from "@hypercrawl/shared";
import { buildServerDeps, createServer, defaultExecuteApplication, buildApplyConfig, createRestFacade, buildRestFacadeDeps, buildHealthReporter, currentTenant, probeAccount } from "@hypercrawl/mcp-server";
import { ApiKeyStore } from "@hypercrawl/registry";
import { CookieSchema, startBridgeServer, type Cookie } from "@hypercrawl/bridge";
import { agentCmd, buildServeOptions, cookiesSyncCmd, crawlCmd, doctor, extractCmd, generateCmd, importCmd, jobsCmd, toolsCmd } from "./commands.js";
import type { CrawlAction } from "@hypercrawl/core";
import { isToolType, type ToolType } from "@hypercrawl/agent";
import { authDelete, authList, authSave, MAX_COOKIE_BYTES, storeSessionCookies } from "./session.js";
import { accountSave, accountList, accountRemove, verifyAccount, maskProxyUrl } from "./account.js";
import { readBrowserCookies } from "./browser-cookies.js";
import { authToken } from "./token.js";
import { numericOption } from "./options.js";
import { pushSession } from "./secrets.js";
import { resolveAuthedSession } from "./session-resolve.js";
import type { IncomingMessage } from "node:http";
import { requestTenantEnv } from "./request-tenant-env.js";
import { withFirebaseAuth, firebaseVerifier, isLoopbackPeer } from "./auth-gate.js";
import { CliError, formatCliFailure } from "./errors.js";
import { describeApiKeyCreateFailure } from "./apikey-errors.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";

const VERSION = "0.2.0";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", default: "markdown" },
      domain: { type: "string" },
      tool: { type: "string" },
      transport: { type: "string" },
      "http-port": { type: "string" },
      "http-host": { type: "string" },
      "wait-until": { type: "string" },
      actions: { type: "string" },
      "paginate-next": { type: "string" },
      "max-pages": { type: "string" },
      "page-wait": { type: "string" },
      goal: { type: "string" },
      "from-browser": { type: "string" },
      profile: { type: "string" },
      schema: { type: "string" },
      "allow-domains": { type: "string" },
      "allow-actions": { type: "string" },
      "max-steps": { type: "string" },
      "max-usd": { type: "string" },
      model: { type: "string" },
      tenant: { type: "string" },
      user: { type: "string" },
      name: { type: "string" },
      platform: { type: "string" },
      label: { type: "string" },
      proxy: { type: "string" },
      concurrency: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const [cmd, arg, arg2] = positionals;

  switch (cmd) {
    case "doctor":
      console.log(await doctor());
      return;
    case "crawl": {
      if (!arg) {
        throw new Error(
          "usage: hypercrawl crawl <url> [--format markdown|html] [--wait-until networkidle] [--actions '<json>']",
        );
      }
      const waitUntilRaw = values["wait-until"];
      const allowedWaits = ["load", "domcontentloaded", "networkidle"] as const;
      if (waitUntilRaw && !allowedWaits.includes(waitUntilRaw as (typeof allowedWaits)[number])) {
        throw new Error(`--wait-until must be one of: ${allowedWaits.join(", ")}`);
      }
      let actions: CrawlAction[] | undefined;
      if (values.actions) {
        try {
          const parsed = JSON.parse(values.actions);
          if (!Array.isArray(parsed)) throw new Error("must be a JSON array");
          actions = parsed as CrawlAction[];
        } catch (e) {
          throw new Error(`--actions must be a JSON array of steps: ${(e as Error).message}`);
        }
      }
      const paginate = values["paginate-next"]
        ? {
            nextSelector: values["paginate-next"],
            maxPages: numericOption("--max-pages", values["max-pages"]),
            waitMs: numericOption("--page-wait", values["page-wait"]),
          }
        : undefined;
      console.log(
        await crawlCmd(process.env, arg, values.format === "html" ? "html" : "markdown", {
          waitUntil: waitUntilRaw as "load" | "domcontentloaded" | "networkidle" | undefined,
          actions,
          paginate,
        }),
      );
      return;
    }
    case "jobs": {
      const domains = positionals.slice(1).filter((d) => d.length > 0);
      if (domains.length === 0) {
        throw new Error(
          "usage: hypercrawl jobs <domain...> [--concurrency N] [--json]\n" +
            "  Sweeps each company's careers page for its ATS, reads the real board,\n" +
            "  and reports whether the hiring fingerprint fired. Sequential by default.",
        );
      }
      console.log(
        await jobsCmd(process.env, domains, {
          concurrency: numericOption("--concurrency", values.concurrency),
          json: values.json === true,
        }),
      );
      return;
    }

    case "tools":
      console.log(await toolsCmd(process.env, values.domain ?? arg));
      return;
    case "import":
      if (!arg) throw new Error("usage: hypercrawl import <path-to-registry.db>");
      console.log(await importCmd(process.env, arg));
      return;
    case "generate":
      if (!arg) throw new Error("usage: hypercrawl generate <url>");
      console.log(await generateCmd(process.env, arg));
      return;
    case "extract":
      if (!arg) throw new Error("usage: hypercrawl extract <url> --domain <d> --tool <t>");
      if (!values.domain) throw new Error("hypercrawl extract: --domain is required");
      if (!values.tool) throw new Error("hypercrawl extract: --tool is required");
      console.log(await extractCmd(process.env, arg, values.domain, values.tool));
      return;
    case "cookies": {
      if (arg !== "sync") throw new Error("usage: hypercrawl cookies sync <domain>");
      const domain = positionals[2];
      if (!domain) throw new Error("usage: hypercrawl cookies sync <domain>");
      console.log(await cookiesSyncCmd(process.env, domain));
      return;
    }
    case "auth": {
      const sub = arg;
      if (sub === "save") {
        const domain = positionals[2];
        if (!domain) throw new Error("usage: hypercrawl auth save <domain> [--from-browser <name>] [--profile <name>]");
        // --from-browser reads the profile's own cookie database instead of
        // waiting on the Collector extension, which is the only route in when
        // the extension is not installed or the browser is not one it loads
        // into. Everything downstream of the pull is the shared path.
        const fromBrowser = values["from-browser"];
        const result = fromBrowser
          ? await authSave(process.env, domain, {
              pullCookies: async (d) => readBrowserCookies(fromBrowser, d, { profile: values.profile ?? "Default" }),
            })
          : await authSave(process.env, domain);
        const via = fromBrowser ? ` from ${fromBrowser}` : "";
        console.log(`Saved session for ${result.domain}${via}: ${result.cookieCount} cookies (encrypted, per-tenant)`);
        if (result.droppedOversized.length > 0) {
          // Loud on purpose: the session still works, but the operator should know
          // which cookies are not in it before debugging a site that half-loads.
          console.log(
            `  skipped ${result.droppedOversized.length} cookie(s) over ${MAX_COOKIE_BYTES} bytes: ` +
              `${result.droppedOversized.join(", ")}`,
          );
        }
        return;
      }
      if (sub === "list") {
        const entries = await authList(process.env);
        if (entries.length === 0) {
          console.log("No saved sessions. Run `hypercrawl auth save <domain>`.");
          return;
        }
        console.log(entries.map((e) => `${e.domain}\t${e.cookieCount} cookies\t${e.savedAt}`).join("\n"));
        return;
      }
      if (sub === "push") {
        const domain = positionals[2];
        if (!domain) throw new Error("usage: hypercrawl auth push <domain>");
        const result = await pushSession(process.env, domain);
        console.log(`Pushed session/${result.domain} -> secret ${result.secretId} version ${result.version}`);
        return;
      }
      if (sub === "token") {
        const { idToken, expiresInSec } = await authToken(process.env);
        // stdout = token only (pipeable: TOKEN=$(hypercrawl auth token)); diagnostics to stderr.
        console.error(`hypercrawl: minted Firebase ID token (expires in ~${expiresInSec}s)`);
        console.log(idToken);
        return;
      }
      throw new Error("usage: hypercrawl auth <save|list|push> <domain> | token");
    }
    case "account": {
      const sub = arg;
      if (sub === "add") {
        const platform = values.platform;
        const label = values.label;
        if (!platform || !label) {
          throw new Error(
            "usage: hypercrawl account add --platform <ig|x|facebook|tiktok|linkedin> --label <name> " +
              "[--proxy <sticky-residential-url>] [--from-browser <name>] [--profile <name>] [--domain <d>]",
          );
        }
        // Same capture routes as `auth save`: the Collector extension by default,
        // or the browser profile's own cookie DB with --from-browser.
        const fromBrowser = values["from-browser"];
        const result = await accountSave(process.env, {
          platform,
          label,
          ...(values.proxy ? { proxyUrl: values.proxy } : {}),
          ...(values.domain ? { domain: values.domain } : {}),
          ...(fromBrowser
            ? { pullCookies: async (d) => readBrowserCookies(fromBrowser, d, { profile: values.profile ?? "Default" }) }
            : {}),
        });
        const via = fromBrowser ? ` from ${fromBrowser}` : "";
        const pinned = values.proxy ? `, pinned to ${maskProxyUrl(values.proxy)}` : "";
        console.log(
          `Enrolled ${result.platform} account "${result.label}"${via}: ${result.cookieCount} cookies (encrypted, healthy${pinned})`,
        );
        return;
      }
      if (sub === "list") {
        const accounts = await accountList(process.env);
        if (accounts.length === 0) {
          console.log("No pooled accounts. Run `hypercrawl account add --platform <p> --label <l>`.");
          return;
        }
        console.log(
          accounts
            .map((a) => {
              const cooldown = a.cooldownUntil ? ` until ${new Date(a.cooldownUntil).toISOString()}` : "";
              const proxy = a.proxyUrl ? `\t${a.proxyUrl}` : "";
              return `${a.platform}/${a.label}\t${a.health}${cooldown}\tbans=${a.banCount}${proxy}`;
            })
            .join("\n"),
        );
        return;
      }
      if (sub === "remove") {
        const platform = values.platform;
        const label = values.label;
        if (!platform || !label) {
          throw new Error("usage: hypercrawl account remove --platform <p> --label <name>");
        }
        const removed = await accountRemove(process.env, { platform, label });
        console.log(
          removed > 0
            ? `Retired ${platform} account "${label}".`
            : `No ${platform} account "${label}" to retire.`,
        );
        return;
      }
      if (sub === "verify") {
        const platform = values.platform;
        const label = values.label;
        if (!platform || !label) {
          throw new Error("usage: hypercrawl account verify --platform <p> --label <name>");
        }
        // Live probe: drive the account's session to a canonical profile and check
        // native extraction actually works, then write the health back.
        const result = await verifyAccount(process.env, {
          platform,
          label,
          probe: (input) => probeAccount(process.env, input.platform, input.storageState, input.proxyUrl),
        });
        if (!result.found) {
          console.log(`No ${platform} account "${label}" with a stored session. Enroll it first with 'account add'.`);
          return;
        }
        console.log(
          result.ok
            ? `Verified ${platform} account "${label}": session authenticates (marked healthy).`
            : `Could not verify ${platform} account "${label}": native capture returned nothing (marked cooling — session may be expired or login-walled).`,
        );
        return;
      }
      throw new Error("usage: hypercrawl account <add|list|remove|verify>");
    }
    case "agent": {
      if (!arg) {
        throw new Error(
          "usage: hypercrawl agent <start-url> --goal '<goal>' [--schema '<json>'] " +
            "[--allow-domains a.com,b.com] [--allow-actions navigate,read_page,click,...] " +
            "[--max-steps N] [--max-usd N] [--model <id>]",
        );
      }
      if (!values.goal) throw new Error("hypercrawl agent: --goal is required");
      let schema: Record<string, unknown> | undefined;
      if (values.schema) {
        try {
          const parsed = JSON.parse(values.schema);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("must be a JSON object");
          }
          schema = parsed as Record<string, unknown>;
        } catch (e) {
          throw new Error(`--schema must be a JSON Schema object: ${(e as Error).message}`);
        }
      }
      const allowDomains = values["allow-domains"]
        ? values["allow-domains"].split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      let allowActions: ToolType[] | undefined;
      if (values["allow-actions"]) {
        const parts = values["allow-actions"].split(",").map((s) => s.trim()).filter(Boolean);
        const bad = parts.filter((p) => !isToolType(p));
        if (bad.length) throw new Error(`--allow-actions has unknown tool(s): ${bad.join(", ")}`);
        allowActions = parts.filter(isToolType);
      }
      console.log(
        await agentCmd(process.env, arg, {
          goal: values.goal,
          schema,
          allowDomains,
          allowActions,
          maxSteps: numericOption("--max-steps", values["max-steps"]),
          maxUsd: numericOption("--max-usd", values["max-usd"]),
          model: values.model,
        }),
      );
      return;
    }
    case "apikey": {
      // Mint / list / revoke API keys for the REST façade. Needs a database.
      if (!process.env.DATABASE_URL) {
        throw new CliError("apikey requires DATABASE_URL (the api_keys table lives in Postgres).");
      }
      const store = new ApiKeyStore();
      if (arg === "create") {
        const tenant = values.tenant;
        const user = values.user;
        const name = values.name;
        if (!tenant || !user || !name) {
          throw new CliError(
            "usage: hypercrawl apikey create --tenant <id> --user <id> --name <label>",
          );
        }
        // --tenant and --user are foreign keys; describeApiKeyCreateFailure turns
        // the driver's constraint violation into which of the two is missing.
        const created = await store
          .create(tenant, { userId: user, name })
          .catch((err: unknown) => {
            throw describeApiKeyCreateFailure(err, { tenantId: tenant, userId: user });
          });
        const { apiKey, id } = created;
        console.log(`API key created (id ${id}) for tenant '${tenant}'.`);
        console.log("Store it now — it is shown ONCE and only its hash is kept:");
        console.log(`  ${apiKey}`);
      } else if (arg === "list") {
        const tenant = values.tenant;
        if (!tenant) throw new CliError("usage: hypercrawl apikey list --tenant <id>");
        const keys = await store.list(tenant);
        if (keys.length === 0) {
          console.log(`No API keys for tenant '${tenant}'.`);
        } else {
          console.log(
            keys
              .map(
                (k) =>
                  `${k.id}\t${k.name}\t${k.isActive ? "active" : "revoked"}\tlast_used=${k.lastUsedAt?.toISOString() ?? "never"}`,
              )
              .join("\n"),
          );
        }
      } else if (arg === "revoke") {
        const tenant = values.tenant;
        if (!tenant || !arg2) throw new CliError("usage: hypercrawl apikey revoke <id> --tenant <id>");
        await store.revoke(tenant, arg2);
        console.log(`Revoked API key ${arg2} for tenant '${tenant}'.`);
      } else {
        throw new CliError("usage: hypercrawl apikey <create|list|revoke> ...");
      }
      return;
    }
    case "serve": {
      const cfg = loadConfig();
      const bridge = await startBridgeServer({ port: cfg.wsPort, handlers: {} });
      // On the VM, seed authed contexts from Secret Manager sessions when a project
      // is configured. No project -> plain (unauthed) fetch. A missing session for a
      // domain falls back to a plain fetch rather than failing the whole crawl.
      const gcpProject = process.env.HYPERCRAWL_GCP_PROJECT;
      const resolveStorageState = async (u: string) => {
        let domain: string;
        try {
          domain = new URL(u).hostname;
        } catch {
          return undefined;
        }
        // Unified authed-session resolution: DB-first (the encrypted per-tenant store
        // that hypercrawl_auth_save writes), then the legacy GCP Secret Manager source,
        // then unauthed. Tenant follows per-request tenancy so the lookup matches the
        // tenant every other handler runs under (deps.tenantId's resolution).
        // The real hostname is passed through here too (see commands.ts) — the
        // candidate walk in getSession/resolveAuthedSession already tries the
        // exact host before falling back to apex, so stripping www here would
        // hide www-saved sessions from their own serve requests.
        const tenantId = currentTenant() ?? process.env.HYPERCRAWL_TENANT_ID ?? "local";
        const { storageState } = await resolveAuthedSession({
          domain,
          tenantId,
          hasDb: Boolean(process.env.DATABASE_URL),
          gcpProject,
        });
        return storageState;
      };
      const fetchHtml = async (
        u: string,
        // Carry the full core FetchOptions surface (waitUntil/actions AND the Batch-1
        // backend/headless selectors) into the rendered fetch.
        fopts?: FetchOptions,
      ): Promise<string> => {
        const storageState = await resolveStorageState(u);
        return fetchRenderedHtml(u, storageState ? { ...fopts, storageState } : fopts);
      };
      // Shared base wiring (registry + generate gated on the key) comes from
      // buildServerDeps; keep the session-seeded browser inside its recovery pipeline
      // so timeouts and blocked pages can reach the configured fallback routes.
      const serveDeps = buildServerDeps(process.env, {
        version: VERSION,
        renderHtml: fetchHtml,
        resolveStorageState,
        getCookies: async (domain: string): Promise<Cookie[]> => {
          const raw = await bridge.callExtension({ type: "cookies.pull", domain });
          return CookieSchema.array().parse(raw);
        },
        // The session store lives here in the CLI; mcp-server takes these as
        // injected deps because it cannot import from this package (the CLI
        // depends on mcp-server, so the import would be a cycle).
        authSave: (domain: string) => authSave(requestTenantEnv(process.env), domain),
        authList: () => authList(requestTenantEnv(process.env)),
        authImport: (domain: string, cookies: Cookie[]) =>
          storeSessionCookies(requestTenantEnv(process.env), domain, cookies),
        authDelete: (domain: string) => authDelete(requestTenantEnv(process.env), domain),
        accountSave: (input) => accountSave(requestTenantEnv(process.env), input),
        accountList: () => accountList(requestTenantEnv(process.env)),
        accountVerify: (input) =>
          verifyAccount(requestTenantEnv(process.env), {
            ...input,
            probe: (p) => probeAccount(process.env, p.platform, p.storageState, p.proxyUrl),
          }),
        // doctor() returns one blob; ops-tools wants lines.
        doctor: async () => (await doctor(process.env)).split("\n"),
      });
      const server = createServer(serveDeps);
      const serveOpts = buildServeOptions(process.env, {
        transport: values.transport === "http" ? "http" : undefined,
        httpHost: values["http-host"],
        httpPort: numericOption("--http-port", values["http-port"]),
      });
      if (serveOpts.transport === "http") {
        const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
        const http = await import("node:http");
        // Firebase Auth gate. Verified by the Admin SDK against HYPERCRAWL_GCP_PROJECT.
        // Loopback/local dev can bypass with HYPERCRAWL_AUTH_DISABLED=1 (never default).
        const authDisabled = process.env.HYPERCRAWL_AUTH_DISABLED === "1";
        // A shared service token is a complete credential configuration on its
        // own — it does not need a Firebase project, because it never reaches
        // verifyIdToken. Requiring HYPERCRAWL_GCP_PROJECT anyway would refuse to
        // start a deployment whose only intended caller is a service.
        const mcpSharedToken = process.env.HYPERCRAWL_MCP_TOKEN ?? "";
        const apiKeyStore = process.env.DATABASE_URL ? new ApiKeyStore() : undefined;
        if (!authDisabled && !gcpProject && !mcpSharedToken && !apiKeyStore) {
          throw new Error(
            "HTTP transport requires DATABASE_URL (for per-user API keys), HYPERCRAWL_GCP_PROJECT (for Firebase token verification), " +
              "HYPERCRAWL_MCP_TOKEN (for a shared service credential), " +
              "or HYPERCRAWL_AUTH_DISABLED=1 for loopback/local dev.",
          );
        }
        const mcpHandler = createStatelessHttpMcpHandler(
          () => createServer(serveDeps),
          () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }),
        );
        const gated = withFirebaseAuth(
          {
            verify: firebaseVerifier(gcpProject ?? ""),
            disabled: authDisabled,
            sharedToken: mcpSharedToken,
            resolveApiKey: apiKeyStore ? (key) => apiKeyStore.resolveTenant(key) : undefined,
            resolveUserTenant: apiKeyStore ? (uid) => apiKeyStore.resolveUserTenant(uid) : undefined,
          },
          mcpHandler,
        );
        // Optional shared-secret for the REST shim (the plain-HTTP `/crawl` route
        // below, used by non-MCP clients like the cliqk apply driver). When set,
        // require `Authorization: Bearer <token>`; when unset, the loopback/local
        // dev case is open (same spirit as HYPERCRAWL_AUTH_DISABLED).
        const restToken = process.env.HYPERCRAWL_REST_TOKEN ?? "";
        // Fail closed. `if (restToken)` left /crawl and /apply open to anything
        // that reached the process whenever the secret was unset or empty —
        // the inverse of the guard's intent, and the same shape as the
        // HYPERCRAWL_AUTH_DISABLED bypass. With no token configured only
        // loopback may call these routes.
        const restAllowed = (req: IncomingMessage): boolean => {
          const auth = (req.headers["authorization"] as string | undefined) ?? "";
          if (restToken) return auth === `Bearer ${restToken}`;
          return isLoopbackPeer(req);
        };
        // Tenant-aware REST façade at /v1/* (API-key auth). The key store needs a
        // database; without one, authed routes fail closed (no key can resolve).
        // ONE readiness reporter for both surfaces. The plain /health shim and
        // /v1/health used to be independent constants, so "verify the deploy with
        // GET /health" checked nothing at all; sharing the reporter means the
        // documented deploy check is the same check the façade answers.
        const health = buildHealthReporter({ version: VERSION });
        const restFacade = createRestFacade(
          buildRestFacadeDeps(serveDeps, {
            health,
            ...(authDisabled ? { authDisabled: true } : {}),
            ...(apiKeyStore
              ? {
                  resolveTenant: async (key: string) => {
                    const r = await apiKeyStore.resolveTenant(key);
                    return r ? { tenantId: r.tenantId, permissions: r.permissions } : null;
                  },
                }
              : {}),
          }),
        );
        assertBrokerAuthConfiguration();
        const credentialHandler = createNebosCredentialHandler();
        const httpServer = http.createServer((req, res) => {
          if ((req.url ?? "").startsWith("/internal/mcp-credentials")) {
            void credentialHandler(req, res);
            return;
          }
          // Tenant-aware REST façade — API-key auth, per-request tenant.
          if ((req.url ?? "").split("?")[0]?.startsWith("/v1/")) {
            restFacade(req, res);
            return;
          }
          // Liveness: the process is up. A constant is the whole answer.
          if (req.method === "GET" && req.url === "/healthz") {
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true, status: "alive" }));
            return;
          }
          // Readiness: can we serve? Same reporter as /v1/health, so the deploy
          // check documented in the README fails when the data path is dead
          // instead of confirming a socket.
          if (req.method === "GET" && req.url === "/health") {
            void health()
              .then((report) => {
                res.statusCode = report.ok ? 200 : 503;
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify(report));
              })
              .catch((err: unknown) => {
                res.statusCode = 503;
                res.setHeader("content-type", "application/json");
                res.end(
                  JSON.stringify({
                    ok: false,
                    status: "down",
                    checks: {},
                    detail: err instanceof Error ? err.message : String(err),
                  }),
                );
              });
            return;
          }
          // REST crawl shim: `POST /crawl { url, waitUntil?, actions?, format? }`
          // -> `{ html, markdown }`. Mirrors the hypercrawl_crawl MCP tool but over
          // plain REST so the cliqk brand-deal apply driver can drive a page
          // (fill/click) and read it back without speaking MCP JSON-RPC.
          if (req.method === "POST" && (req.url === "/crawl" || (req.url ?? "").startsWith("/crawl?"))) {
            let crawlBody = "";
            req.on("data", (chunk) => { crawlBody += chunk; });
            req.on("end", async () => {
              try {
                if (!restAllowed(req)) {
                  res.statusCode = 401;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "unauthorized" }));
                  return;
                }
                const input = (crawlBody ? JSON.parse(crawlBody) : {}) as {
                  url?: string;
                  waitUntil?: "load" | "domcontentloaded" | "networkidle";
                  actions?: CrawlAction[];
                  format?: "html" | "markdown";
                };
                if (!input.url) {
                  res.statusCode = 400;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "url is required" }));
                  return;
                }
                const html = await fetchHtml(input.url, {
                  ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
                  ...(input.actions ? { actions: input.actions } : {}),
                });
                const { markdown } = extractPageData(html);
                res.statusCode = 200;
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify({ html, markdown }));
              } catch (err) {
                if (!res.headersSent) {
                  res.statusCode = 500;
                  res.setHeader("content-type", "application/json");
                }
                const message = err instanceof Error ? err.message : String(err);
                try { res.end(JSON.stringify({ error: message })); } catch { /* already ended */ }
              }
            });
            return;
          }
          // REST apply route: `POST /apply { url, profile, confirm?, context?, backend?, headless?,
          // driver?, storageState?, maxSteps?, maxUsd? }` -> the dry-run PREVIEW (default) or the
          // submission result. Mirrors the hypercrawl_apply MCP tool over plain REST so the cliqk
          // creator-outbound apply driver can execute an application without speaking MCP JSON-RPC.
          // SAFETY: `confirm` is threaded VERBATIM via buildApplyConfig — a real submit fires ONLY
          // on confirm:true; omitted => dry-run. The gate lives in the orchestrator core, not here.
          if (req.method === "POST" && (req.url === "/apply" || (req.url ?? "").startsWith("/apply?"))) {
            let applyBody = "";
            req.on("data", (chunk) => { applyBody += chunk; });
            req.on("end", async () => {
              try {
                if (!restAllowed(req)) {
                  res.statusCode = 401;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "unauthorized" }));
                  return;
                }
                const input = (applyBody ? JSON.parse(applyBody) : {}) as Partial<
                  Parameters<typeof buildApplyConfig>[0]
                >;
                if (!input.url || typeof input.url !== "string") {
                  res.statusCode = 400;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "url is required" }));
                  return;
                }
                if (!input.profile || typeof input.profile !== "object") {
                  res.statusCode = 400;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "profile is required (CreatorProfile { fields, answers? })" }));
                  return;
                }
                const result = await defaultExecuteApplication(
                  buildApplyConfig(input as Parameters<typeof buildApplyConfig>[0]),
                );
                res.statusCode = 200;
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify(result));
              } catch (err) {
                if (!res.headersSent) {
                  res.statusCode = 500;
                  res.setHeader("content-type", "application/json");
                }
                const message = err instanceof Error ? err.message : String(err);
                try { res.end(JSON.stringify({ error: message })); } catch { /* already ended */ }
              }
            });
            return;
          }
          let body = "";
          req.on("data", (chunk) => { body += chunk; });
          req.on("end", async () => {
            let parsed: unknown;
            try { parsed = body ? JSON.parse(body) : undefined; } catch { parsed = undefined; }
            try {
              await gated(req, res, parsed);
            } catch (err) {
              if (!res.headersSent) {
                res.statusCode = 500;
                res.setHeader("content-type", "application/json");
              }
              const message = err instanceof Error ? err.message : String(err);
              try {
                res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message }, id: null }));
              } catch { /* res may already be ended */ }
            }
          });
        });
        httpServer.listen(serveOpts.httpPort, serveOpts.httpHost, () => {
          const origin = `http://${serveOpts.httpHost}:${serveOpts.httpPort}`;
          console.error(`hypercrawl HTTP MCP listening on ${origin}/mcp`);
          console.error(`hypercrawl REST crawl shim on POST ${origin}/crawl (health: GET ${origin}/health)`);
          console.error(`hypercrawl REST apply route on POST ${origin}/apply (dry-run unless confirm:true)`);
        });
        return;
      }
      await server.connect(new StdioServerTransport());
      return;
    }
    default:
      console.log(
        [
          "hypercrawl <command>",
          "  doctor                                  env/health check",
          "  crawl <url> [--format ..]               fetch + markdown (or html)",
          "         [--wait-until networkidle]        wait for network idle before capture (SPAs)",
          "         [--actions '<json>']              run steps before capture: [{\"type\":\"click\",\"selector\":..}]",
          "         [--paginate-next <selector>]      walk pages by clicking this 'next' control",
          "         [--max-pages N] [--page-wait ms]  pagination cap + settle delay",
          "  tools [--domain d]                      list registry tools",
          "  import <registry.db>                    import a legacy registry",
          "  generate <url>                          generate tools for a site (requires ANTHROPIC_API_KEY)",
          "  extract <url> --domain <d> --tool <t>   run a generated tool",
          "  agent <start-url> --goal '<goal>'        autonomous browse-AND-act agent",
          "         [--schema '<json>']               JSON Schema the final data must satisfy",
          "         [--allow-domains a.com,b.com]      navigable hosts (default: start-url host)",
          "         [--allow-actions navigate,click..] permitted tools (default: all)",
          "         [--max-steps N] [--max-usd N] [--model <id>]",
          "  cookies sync <domain>                   pull cookies from the Collector extension",
          "  auth save <domain>                      capture a logged-in session (storageState) locally",
          "  auth list                               list saved sessions (domain, cookies, mtime)",
          "  auth push <domain>                      upload a saved session to Secret Manager",
          "  auth token                              mint a Firebase ID token (Bearer) for the MCP endpoint",
          "  serve [--transport http|stdio]          run the MCP server (+ bridge); http exposes /mcp + /v1",
          "         [--http-port N] [--http-host H]",
          "  apikey create --tenant <id> --user <id> --name <label>   mint a REST API key (shown once)",
          "  apikey list --tenant <id>               list a tenant's API keys",
          "  apikey revoke <id> --tenant <id>        revoke an API key",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(formatCliFailure(err));
  process.exitCode = 1;
});
