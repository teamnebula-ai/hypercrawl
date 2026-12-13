import { describe, expect, it } from "vitest";
import { pgTlsConfig } from "./tls.js";

const host = "postgresql://u:p@db.example.test:5432/app";

describe("pgTlsConfig", () => {
  it("verifies the certificate and hostname when sslmode requires TLS", () => {
    for (const mode of ["require", "verify-full"]) {
      const out = pgTlsConfig(`${host}?sslmode=${mode}`, {});
      expect(out.ssl).toEqual({ rejectUnauthorized: true });
      expect(out.connectionString).toBe(host);
    }
  });

  it("verifies the chain but not the hostname for verify-ca", () => {
    const out = pgTlsConfig(`${host}?sslmode=verify-ca`, {});
    expect(out.ssl?.rejectUnauthorized).toBe(true);
    expect(out.ssl?.checkServerIdentity?.("x", {} as never)).toBeUndefined();
  });

  it("requires verified TLS for Supabase even without sslmode", () => {
    expect(pgTlsConfig("postgres://u:p@aws-0-x.pooler.supabase.com:6543/postgres", {}).ssl).toEqual({ rejectUnauthorized: true });
  });

  it("uses a private CA from HYPERCRAWL_DB_CA_CERT", () => {
    const ca = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    expect(pgTlsConfig(`${host}?sslmode=require`, { HYPERCRAWL_DB_CA_CERT: ca }).ssl).toEqual({ rejectUnauthorized: true, ca });
  });

  it("only skips verification with the explicit HYPERCRAWL_DB_TLS_INSECURE=1 opt-out", () => {
    expect(pgTlsConfig(`${host}?sslmode=require`, { HYPERCRAWL_DB_TLS_INSECURE: "1" }).ssl).toEqual({ rejectUnauthorized: false });
    expect(pgTlsConfig(`${host}?sslmode=require`, { HYPERCRAWL_DB_TLS_INSECURE: "true" }).ssl).toEqual({ rejectUnauthorized: true });
  });

  it("leaves TLS off for disable/prefer/absent and strips ssl params so pg cannot override the policy", () => {
    expect(pgTlsConfig(host, {})).toEqual({ connectionString: host, ssl: undefined });
    expect(pgTlsConfig(`${host}?sslmode=disable&application_name=hc`, {})).toEqual({
      connectionString: `${host}?application_name=hc`, ssl: undefined,
    });
    expect(pgTlsConfig(`${host}?sslmode=prefer`, {}).ssl).toBeUndefined();
  });

  it("passes keyword/value connection strings through", () => {
    expect(pgTlsConfig("host=db user=u", {})).toEqual({ connectionString: "host=db user=u", ssl: undefined });
  });
});
