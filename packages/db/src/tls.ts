/**
 * Postgres TLS policy shared by every pool and client HyperCrawl opens.
 *
 * Verifies the server certificate by default whenever the connection uses TLS:
 *
 *   sslmode=require | verify-full   -> TLS, certificate chain AND hostname verified
 *   sslmode=verify-ca               -> TLS, chain verified, hostname not checked
 *   sslmode=disable | allow | prefer | absent -> no TLS (pg's own default)
 *   Supabase hosts                  -> TLS required even without sslmode
 *
 * A private CA (Supabase, RDS, self-signed) is supplied with HYPERCRAWL_DB_CA_CERT
 * (PEM text), HYPERCRAWL_DB_CA_FILE (path) or the URL's `sslrootcert` (path).
 * HYPERCRAWL_DB_TLS_INSECURE=1 is the explicit local-dev opt-out: TLS stays on but
 * the certificate is not verified. It is never the default.
 *
 * The ssl* parameters are removed from the connection string because pg lets the
 * parsed URL override the explicit `ssl` object, which would silently replace
 * this policy with pg-connection-string's.
 */

import { readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import { isSupabaseConnectionString } from "./connection.js";

type Env = Record<string, string | undefined>;

const SSL_PARAMS = ["sslmode", "ssl", "sslrootcert", "sslcert", "sslkey", "sslnegotiation", "uselibpqcompat"];
const TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);

export interface PgTlsConfig {
  connectionString: string;
  ssl: ConnectionOptions | undefined;
}

let warnedInsecure = false;

/** Resolve the connection string and `ssl` option for one Postgres URL. */
export function pgTlsConfig(connectionString: string, env: Env = process.env): PgTlsConfig {
  let uri: URL;
  try {
    uri = new URL(connectionString);
  } catch {
    // keyword=value strings are passed through to pg unchanged.
    return { connectionString, ssl: undefined };
  }
  const params = uri.searchParams;
  const sslParam = params.get("ssl");
  let mode = params.get("sslmode")?.toLowerCase();
  if (!mode && (sslParam === "true" || sslParam === "1")) mode = "require";
  if (!mode && isSupabaseConnectionString(connectionString)) mode = "require";
  const rootCertPath = params.get("sslrootcert");
  const certPath = params.get("sslcert");
  const keyPath = params.get("sslkey");
  for (const name of SSL_PARAMS) params.delete(name);
  const stripped = uri.toString();
  if (!mode || !TLS_MODES.has(mode)) return { connectionString: stripped, ssl: undefined };

  if (env.HYPERCRAWL_DB_TLS_INSECURE === "1") {
    if (!warnedInsecure) {
      warnedInsecure = true;
      console.warn("[hypercrawl:db] HYPERCRAWL_DB_TLS_INSECURE=1: database TLS certificate is NOT verified (local dev only)");
    }
    return { connectionString: stripped, ssl: { rejectUnauthorized: false } };
  }

  const ssl: ConnectionOptions = { rejectUnauthorized: true };
  const ca = env.HYPERCRAWL_DB_CA_CERT
    || (env.HYPERCRAWL_DB_CA_FILE ? readFileSync(env.HYPERCRAWL_DB_CA_FILE, "utf8") : undefined)
    || (rootCertPath && rootCertPath !== "system" ? readFileSync(rootCertPath, "utf8") : undefined);
  if (ca) ssl.ca = ca;
  if (certPath) ssl.cert = readFileSync(certPath, "utf8");
  if (keyPath) ssl.key = readFileSync(keyPath, "utf8");
  if (mode === "verify-ca") ssl.checkServerIdentity = () => undefined;
  return { connectionString: stripped, ssl };
}
