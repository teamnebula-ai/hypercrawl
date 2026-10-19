import { describe, expect, it } from "vitest";
import { serviceConnectionConfig } from "./client.js";

describe("serviceConnectionConfig", () => {
  it("moves Neon pooler service connections to the direct endpoint", () => {
    const out = serviceConnectionConfig(
      "postgresql://runtime:placeholder@ep-example-pooler.c-12.us-east-1.aws.neon.tech/neondb?sslmode=require"
    );
    expect(new URL(out.connectionString).hostname).toBe("ep-example.c-12.us-east-1.aws.neon.tech");
    expect(out.options).toBe("-c role=hypercrawl_service");
  });

  it("keeps non-Neon connections on their configured host", () => {
    const out = serviceConnectionConfig("postgresql://runtime:placeholder@db.example.test/app");
    expect(new URL(out.connectionString).hostname).toBe("db.example.test");
    expect(out.options).toBe("-c role=hypercrawl_service");
  });
});
