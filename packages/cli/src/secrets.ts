import { isLinkedInDomain, assertNoLinkedInStorageState, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import { readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "@hypercrawl/shared";
import type { StorageState } from "./session.js";
import { canonicalSessionDomain, getSession, normalizeHost, sessionDomainCandidates } from "@hypercrawl/registry";

type Env = Record<string, string | undefined>;

// Minimal subset of @google-cloud/secret-manager's SecretManagerServiceClient that
// these functions need. Injectable so tests pass a fake; the real client is
// lazy-constructed only when none is given.
export interface SecretClient {
  createSecret(req: {
    parent: string;
    secretId: string;
    secret: { replication: { automatic: Record<string, never> } };
  }): Promise<unknown>;
  addSecretVersion(req: {
    parent: string;
    payload: { data: Buffer };
  }): Promise<{ name?: string | null }>;
  accessSecretVersion(req: {
    name: string;
  }): Promise<{ payload?: { data?: Uint8Array | string | null } | null }>;
}

// gRPC status codes we care about.
const ALREADY_EXISTS = 6;
const NOT_FOUND = 5;

/**
 * Thrown only when a session secret is genuinely absent (gRPC NOT_FOUND or an
 * empty payload). The serve path treats this — and ONLY this — as "no session
 * configured, fall back to a plain unauthed fetch". Any other failure
 * (PERMISSION_DENIED, network, transport, parse) propagates as a real error so
 * a misconfigured IAM binding or outage fails loudly instead of silently
 * downgrading an authed crawl to an anonymous one.
 */
export class SessionUnavailableError extends Error {
  constructor(domain: string, detail?: string) {
    // Match secretIdFor so operators can grep Secret Manager with the same id.
    super(
      "secret_unavailable: session__" +
        domain.replace(/[^a-zA-Z0-9_-]/g, "_") +
        (detail ? ` — ${detail}` : ""),
    );
    this.name = "SessionUnavailableError";
  }
}

function statusCode(err: unknown): number | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? (err as { code?: number }).code
    : undefined;
}

function isAlreadyExists(err: unknown): boolean {
  if (statusCode(err) === ALREADY_EXISTS) return true;
  return err instanceof Error && /already.?exists/i.test(err.message);
}

/**
 * Map an already-normalized host to its Secret Manager id (no www strip).
 * Used by loadSession's candidate walk so a legacy `session__www_*` secret
 * remains reachable. Only hostname-shaped values are accepted — injective
 * among valid DNS hosts because dots become underscores and `_` never appears
 * in DNS labels.
 */
export function secretIdForHost(host: string): string {
  const normalized = normalizeHost(host);
  if (!normalized) throw new Error(`invalid session domain: ${JSON.stringify(host)}`);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized)) {
    return "session__" + normalized.replace(/\./g, "_");
  }
  const labels = normalized.split(".");
  if (
    labels.length < 2 ||
    labels.some((l) => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l))
  ) {
    throw new Error(
      `invalid session domain: ${JSON.stringify(host)} (expected a hostname like example.com)`,
    );
  }
  return "session__" + normalized.replace(/\./g, "_");
}

/** Canonical write path: strip www., then map to Secret Manager id. */
export function secretIdFor(domain: string): string {
  return secretIdForHost(canonicalSessionDomain(domain) || normalizeHost(domain));
}

function requireProject(env: Env): string {
  const project = env.HYPERCRAWL_GCP_PROJECT;
  if (!project) {
    throw new Error("HYPERCRAWL_GCP_PROJECT is not set. Set it to the target GCP project id.");
  }
  return project;
}

let realClient: SecretClient | undefined;
async function defaultClient(): Promise<SecretClient> {
  if (realClient) return realClient;
  const { SecretManagerServiceClient } = await import("@google-cloud/secret-manager");
  const sm = new SecretManagerServiceClient();
  realClient = {
    async createSecret(req) {
      const [res] = await sm.createSecret(req);
      return res;
    },
    async addSecretVersion(req) {
      const [res] = await sm.addSecretVersion(req);
      return res;
    },
    async accessSecretVersion(req) {
      const [res] = await sm.accessSecretVersion(req);
      return res;
    },
  };
  return realClient;
}

export interface PushSessionOpts {
  client?: SecretClient;
  /**
   * Override the session source. Defaults to the encrypted per-tenant store,
   * which is where `auth save` writes.
   */
  loadSession?: (tenantId: string, domain: string) => Promise<StorageState | null>;
  /** @deprecated Legacy plaintext-file reader. Only the fallback path uses it. */
  readFile?: (path: string) => Promise<string>;
}

export interface PushSessionResult {
  domain: string;
  secretId: string;
  version: string;
}

export async function pushSession(
  env: Env,
  domain: string,
  opts: PushSessionOpts = {},
): Promise<PushSessionResult> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const project = requireProject(env);
  const cfg = loadConfig(env);
  const client = opts.client ?? (await defaultClient());
  const canonical = canonicalSessionDomain(domain) || domain;

  const secretId = secretIdFor(canonical);

  // Read from the encrypted per-tenant store, which is where `auth save`
  // writes. Persistence moved there from a plaintext
  // <dataDir>/sessions/<domain>.json file and this reader was not moved with
  // it, so `auth save` followed by `auth push` — the documented two-step —
  // failed with ENOENT on a path nothing writes any more.
  const load = opts.loadSession ?? ((t: string, d: string) => getSession(t, d));
  const tenantId = env.HYPERCRAWL_TENANT_ID || "local";
  const state = await load(tenantId, canonical);

  let payload: string;
  if (state) {
    payload = JSON.stringify(state);
  } else {
    // Fall back to the legacy file so a session captured before the move is
    // still pushable, rather than silently unavailable.
    const readFile = opts.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
    try {
      payload = await readFile(join(cfg.dataDir, "sessions", `${domain}.json`));
    } catch {
      throw new SessionUnavailableError(
        domain,
        `Run \`hypercrawl auth save ${domain}\` first ` +
          `(add --from-browser <name> to read it from a local browser profile).`,
      );
    }
  }

  assertNoLinkedInStorageState(JSON.parse(payload));

  // Create-if-missing; ignore ALREADY_EXISTS.
  try {
    await client.createSecret({
      parent: `projects/${project}`,
      secretId,
      secret: { replication: { automatic: {} } },
    });
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
  }

  const added = await client.addSecretVersion({
    parent: `projects/${project}/secrets/${secretId}`,
    payload: { data: Buffer.from(payload, "utf8") },
  });

  const version = (added.name ?? "").split("/").pop() ?? "";
  return { domain: canonical, secretId, version };
}

export interface LoadSessionOpts {
  client?: SecretClient;
}

/**
 * Read a plain string secret's latest version (e.g. service-caller credentials).
 * Unlike loadSession this does NOT treat NOT_FOUND as a soft fallback — an absent
 * or empty secret is a hard, typed error so a misconfigured caller fails loudly
 * rather than producing an empty credential.
 */
export async function loadSecretString(
  env: Env,
  secretId: string,
  opts: LoadSessionOpts = {},
): Promise<string> {
  const project = requireProject(env);
  const client = opts.client ?? (await defaultClient());
  const name = `projects/${project}/secrets/${secretId}/versions/latest`;
  const res = await client.accessSecretVersion({ name });
  const data = res.payload?.data;
  if (data === null || data === undefined) {
    throw new Error(`secret_unavailable: ${secretId} is empty or missing`);
  }
  return typeof data === "string" ? data : Buffer.from(data).toString("utf8");
}

export async function loadSession(
  env: Env,
  domain: string,
  opts: LoadSessionOpts = {},
): Promise<StorageState> {
  const project = requireProject(env);
  const client = opts.client ?? (await defaultClient());

  // Exact host first, then each parent — mirrors the DB store's
  // sessionDomainCandidates walk so a session saved under a parent domain
  // (e.g. `linkedin.com`) still serves a crawl of `www.linkedin.com` on this
  // fallback path, not just the DB-first one.
  for (const candidate of sessionDomainCandidates(domain)) {
    const secretId = secretIdForHost(candidate);
    const name = `projects/${project}/secrets/${secretId}/versions/latest`;

    let data: Uint8Array | string | null | undefined;
    try {
      const res = await client.accessSecretVersion({ name });
      data = res.payload?.data;
    } catch (err) {
      // Only a genuinely-missing secret falls through to the next candidate.
      // Every other gRPC status (PERMISSION_DENIED, UNAVAILABLE,
      // DEADLINE_EXCEEDED), ADC/credential failure, or transport error must
      // propagate so the caller surfaces the misconfiguration rather than
      // silently crawling unauthed.
      if (statusCode(err) === NOT_FOUND) continue;
      throw err;
    }
    if (data === null || data === undefined) continue;

    const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    return JSON.parse(text) as StorageState;
  }

  throw new SessionUnavailableError(domain);
}
