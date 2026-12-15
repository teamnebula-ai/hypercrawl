/**
 * hypercrawl_script_run: run a named P7.3 action script in an open browser
 * session through the deterministic script runtime (@hypercrawl/scripts). No
 * model is called. Reached through `hypercrawl_act action=script`, which adds
 * the verb-level rules (confirm:true needs idempotencyKey; a keyed call runs once).
 *
 *  - Dry run unless confirm:true: the runtime stops before the irreversible step.
 *  - author:true fingerprints the script's pages from the session (navigation
 *    only, nothing is clicked or typed) and stores the runnable script.
 *  - The runtime's own idempotency store (keyed by the script's inputs) blocks a
 *    repeat even under a new verb key or after the verb cache is gone. It is durable
 *    (Postgres) when the server has a database; otherwise process memory, and each
 *    result says so (receipts: "process_memory").
 *  - LinkedIn: refused unless the owner sets HYPERCRAWL_LINKEDIN_ACT=1, and even
 *    then only in the tenant's LinkedIn profile session (LINKEDIN_PROFILE_REQUIRED),
 *    the same rule browser navigation applies.
 *  - The script's host goes through the egress check, like any URL a tool opens.
 *  - Caps: a daily cap and a minimum gap per tenant and script before any
 *    irreversible step (script-policy.ts, HYPERCRAWL_SCRIPT_DAILY_CAP / _MIN_GAP_S).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isLinkedInDomain, isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import {
  InMemoryIdempotencyStore,
  InMemoryScriptCatalog,
  SCRIPT_LIBRARY,
  authorScript,
  fromPageDriver,
  interpretLoginCheck,
  libraryEntry,
  runScript,
  type IdempotencyStore,
  type ScriptCatalog,
} from "@hypercrawl/scripts";
import type { BrowserSessionStore } from "./browser-sessions.js";
import { egressRefusal } from "./egress-url.js";
import { InMemoryActionHistory, scriptActionPolicy, type ActionHistory } from "./script-policy.js";

export interface ScriptToolDeps {
  /** Authored scripts (an injected catalog must be scoped to the server's tenant). Default: in-memory, per tenant. */
  catalog?: ScriptCatalog;
  /**
   * Runtime idempotency records (receipts). createServer passes the Postgres store whenever a
   * database is configured (script-receipts.ts). Without one: a process-wide in-memory store,
   * which a restart forgets; every result then says receipts: "process_memory".
   */
  idempotencyStore?: IdempotencyStore;
  /** Past irreversible actions for the caps and the minimum gap (script-policy.ts). Default: process memory. */
  actionHistory?: ActionHistory;
  env?: NodeJS.ProcessEnv;
}

/** HYPERCRAWL_LINKEDIN_ACT: an explicit owner decision; off unless 1/true/yes/on. */
export function linkedInActEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes", "on"].includes((env.HYPERCRAWL_LINKEDIN_ACT ?? "").trim().toLowerCase());
}

const LINKEDIN_ACT_REFUSED =
  "acting on LinkedIn is off: LinkedIn sessions are read-only in this product. The owner can allow LinkedIn " +
  "action scripts with HYPERCRAWL_LINKEDIN_ACT=1 (the read-only profile session still applies).";

/** Default catalogs, one per tenant: authoring picks the host a script runs on, so it never crosses tenants. */
const processCatalogs = new Map<string, InMemoryScriptCatalog>();
function tenantCatalog(tenant: string): InMemoryScriptCatalog {
  let c = processCatalogs.get(tenant);
  if (!c) processCatalogs.set(tenant, (c = new InMemoryScriptCatalog()));
  return c;
}
const processStore = new InMemoryIdempotencyStore();
const processHistory = new InMemoryActionHistory();

type TextResult = { isError?: true; content: Array<{ type: "text"; text: string }> };
const fail = (text: string): TextResult => ({ isError: true, content: [{ type: "text", text }] });
const ok = (value: unknown): TextResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

export function registerScriptTools(
  server: McpServer,
  store: BrowserSessionStore,
  tenantId: () => string,
  deps: ScriptToolDeps = {},
): void {
  const idempotency = deps.idempotencyStore ?? processStore;
  const receipts = deps.idempotencyStore ? "store" : "process_memory";
  const policy = scriptActionPolicy({ env: deps.env ?? process.env, history: deps.actionHistory ?? processHistory });
  const env = () => deps.env ?? process.env;

  server.registerTool(
    "hypercrawl_script_run",
    {
      description:
        "Run a named action script (" + SCRIPT_LIBRARY.map((e) => e.id).join(", ") + ") in an open browser session. " +
        "DRY-RUN unless confirm:true. author:true first fingerprints the script's pages (navigation only; url = site base).",
      inputSchema: {
        sessionId: z.string().describe("Session id from hypercrawl_session action=open."),
        scriptId: z.string().min(1).max(200),
        inputs: z.record(z.string(), z.unknown()).optional(),
        confirm: z.boolean().optional(),
        idempotencyKey: z.string().min(1).max(200).optional().describe("Required with confirm:true (any unique string you reuse on retry)."),
        author: z.boolean().optional(),
        url: z.string().url().optional().describe("author: the site base, e.g. https://x.com (defaults to the script's live site)."),
      },
    },
    async ({ sessionId, scriptId, inputs, confirm, idempotencyKey, author, url }) => {
      // The verb checks this too; the tool repeats it so a direct call (toolsets=all) gets the same rule.
      if (confirm === true && author !== true && !idempotencyKey)
        return fail("confirm:true commits an irreversible write and needs an idempotencyKey (any unique string you reuse on retry).");
      const catalog = deps.catalog ?? tenantCatalog(tenantId());
      const session = store.get(sessionId, tenantId());
      if (!session) return fail(`no open browser session "${sessionId}". Open one with hypercrawl_session action=open.`);
      if (isLinkedInUrl(session.driver.currentUrl()) && !session.linkedInProfile) return fail(LINKEDIN_PROFILE_REQUIRED);
      const linkedInOk = linkedInActEnabled(env());

      if (author === true) {
        const entry = libraryEntry(scriptId);
        if (!entry) return fail(`unknown script "${scriptId}"; library: ${SCRIPT_LIBRARY.map((e) => e.id).join(", ")}.`);
        const base = url ?? entry.live?.base;
        if (!base) return fail(`script ${scriptId} is generic: pass url (the site base) to author it.`);
        const host = new URL(base).hostname.toLowerCase();
        const authorHosts = [host, ...(url === undefined ? entry.live?.hostAliases ?? [] : [])];
        if (authorHosts.some(isLinkedInDomain)) {
          if (!linkedInOk) return fail(LINKEDIN_ACT_REFUSED);
          if (!session.linkedInProfile) return fail(LINKEDIN_PROFILE_REQUIRED);
        }
        const refusal = await egressRefusal(base);
        if (refusal) return fail(refusal);
        try {
          const raw = inputs ?? {};
          const authorInputs = Object.fromEntries(Object.entries(raw).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))) as Record<string, string | number | boolean>;
          for (const v of Object.values(authorInputs)) {
            if (typeof v === "string" && /^https?:/i.test(v)) {
              const r = await egressRefusal(v);
              if (r) return fail(r);
            }
          }
          const sameSite = url === undefined ? entry.live?.hostAliases : [];
          const script = await authorScript(entry, fromPageDriver(session.driver), { base, host, hostAliases: sameSite ?? [], inputs: authorInputs });
          await catalog.put(script);
          return ok({ authored: script.id, version: script.version, host: script.site.host, pages: script.pages.map((p) => p.id) });
        } catch (error) {
          return fail(`authoring ${scriptId} failed: ${(error as Error).message}`);
        }
      }

      const script = await catalog.get(scriptId);
      if (!script) {
        const known = libraryEntry(scriptId);
        return fail(known
          ? `script ${scriptId} is not authored on this server yet: call again with author:true (and url for a non-default site) in a signed-in session.`
          : `unknown script "${scriptId}"; authored: ${(await catalog.ids()).join(", ") || "none"}.`);
      }
      const hosts = [script.site.host, ...script.site.hostAliases];
      if (hosts.some(isLinkedInDomain)) {
        if (!linkedInOk) return fail(LINKEDIN_ACT_REFUSED);
        // Same rule as browser navigation: LinkedIn only in the tenant's LinkedIn profile session.
        if (!session.linkedInProfile) return fail(LINKEDIN_PROFILE_REQUIRED);
      }
      const refusal = await egressRefusal(`https://${script.site.host}/`);
      if (refusal) return fail(refusal);

      const driver = fromPageDriver(session.driver);
      const result = await runScript(script, inputs ?? {}, {
        driver,
        mode: confirm === true ? "confirm" : "dry_run",
        store: idempotency,
        scope: tenantId(),
        policy,
        allowLinkedInActing: linkedInOk,
      });
      const entry = libraryEntry(script.id);
      const login = script.intent === "login_check" && entry ? await interpretLoginCheck(entry, result, driver) : undefined;
      const payload = { ...result, ...(login ? { login } : {}), receipts };
      // A failed run (or one that needs re-authoring) is an error, so the verb does not cache it.
      // The runtime's own record still blocks a repeat if the irreversible step may have run.
      if (result.status === "failed" || result.status === "needs_reauthoring") {
        // A login check that found the session signed out answered its question.
        if (login?.state === "logged_out") return ok(payload);
        return { isError: true, content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
      }
      return ok(payload);
    },
  );
}
