import { describe, expect, it } from "vitest";
import { isSupabaseConnectionString } from "./connection.js";

describe("isSupabaseConnectionString", () => {
  it.each([
    "postgres://user:pass@db.example.supabase.com/postgres",
    "postgresql://user:pass@aws-0-us-east-1.pooler.supabase.com/postgres",
    "postgres://user:pass@SUPABASE.COM./postgres",
  ])("accepts a Supabase Postgres hostname boundary: %s", (url) => {
    expect(isSupabaseConnectionString(url)).toBe(true);
  });

  it.each([
    "postgres://user:pass@supabase.com.evil.example/postgres",
    "postgres://supabase.com@evil.example/postgres",
    "postgres://user:pass@evilsupabase.com/postgres",
    "https://db.example.supabase.com/postgres",
    "not a connection string containing supabase.com",
    "",
  ])("rejects a lookalike or invalid connection string: %s", (url) => {
    expect(isSupabaseConnectionString(url)).toBe(false);
  });
});
