import { describe, expect, it } from "vitest";
import {
  databasePoolTimeouts,
  DEFAULT_DATABASE_CONNECTION_TIMEOUT_MS,
  DEFAULT_DATABASE_QUERY_TIMEOUT_MS,
  DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS,
} from "./client.js";

describe("databasePoolTimeouts", () => {
  it("bounds connection acquisition and SQL execution by default", () => {
    expect(databasePoolTimeouts({} as NodeJS.ProcessEnv)).toEqual({
      connectionTimeoutMillis: DEFAULT_DATABASE_CONNECTION_TIMEOUT_MS,
      statement_timeout: DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS,
      query_timeout: DEFAULT_DATABASE_QUERY_TIMEOUT_MS,
    });
  });

  it("accepts positive integer overrides and rejects invalid values", () => {
    expect(databasePoolTimeouts({
      DATABASE_CONNECTION_TIMEOUT_MS: "2500",
      DATABASE_STATEMENT_TIMEOUT_MS: "7000",
      DATABASE_QUERY_TIMEOUT_MS: "9000",
    } as NodeJS.ProcessEnv)).toEqual({
      connectionTimeoutMillis: 2500,
      statement_timeout: 7000,
      query_timeout: 9000,
    });
    expect(databasePoolTimeouts({
      DATABASE_CONNECTION_TIMEOUT_MS: "0",
      DATABASE_STATEMENT_TIMEOUT_MS: "nope",
      DATABASE_QUERY_TIMEOUT_MS: "-1",
    } as NodeJS.ProcessEnv)).toEqual({
      connectionTimeoutMillis: DEFAULT_DATABASE_CONNECTION_TIMEOUT_MS,
      statement_timeout: DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS,
      query_timeout: DEFAULT_DATABASE_QUERY_TIMEOUT_MS,
    });
  });
});
