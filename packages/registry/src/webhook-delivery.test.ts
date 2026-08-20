/**
 * Webhook signing + backoff — pure, no database. The signature must be a stable
 * HMAC-SHA256 hex digest a receiver can verify, and the retry schedule must be
 * exactly 1m, 5m, 25m, 2h, 10h before a delivery is terminal.
 */

import { describe, it, expect } from "vitest";
import { sign, nextAttemptAt, MAX_WEBHOOK_ATTEMPTS } from "./webhook-delivery.js";

describe("sign", () => {
  it("produces the HMAC-SHA256 hex digest of the body under the secret", () => {
    const body = JSON.stringify({ event: "run.succeeded", runId: "r1" });
    // Known vector (openssl-equivalent) — asserting against a fixed digest, not
    // a re-computation, so a change in the signing scheme is caught.
    expect(sign(body, "whsec_test")).toBe(
      "4a03a49382cb4b2ec8944e44b5de4ca4169d35bcf95372157dfcf00f2a3d274e"
    );
  });

  it("changes when the secret changes", () => {
    const body = "{}";
    expect(sign(body, "a")).not.toBe(sign(body, "b"));
  });
});

describe("nextAttemptAt", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const plus = (ms: number) => new Date(now.getTime() + ms).toISOString();

  it("follows the 1m, 5m, 25m, 2h, 10h schedule by attempt number", () => {
    expect(nextAttemptAt(1, now)!.toISOString()).toBe(plus(60_000));
    expect(nextAttemptAt(2, now)!.toISOString()).toBe(plus(5 * 60_000));
    expect(nextAttemptAt(3, now)!.toISOString()).toBe(plus(25 * 60_000));
    expect(nextAttemptAt(4, now)!.toISOString()).toBe(plus(2 * 60 * 60_000));
    expect(nextAttemptAt(5, now)!.toISOString()).toBe(plus(10 * 60 * 60_000));
  });

  it("returns null once the max attempts are exhausted (terminal)", () => {
    expect(nextAttemptAt(MAX_WEBHOOK_ATTEMPTS, now)).not.toBeNull();
    expect(nextAttemptAt(MAX_WEBHOOK_ATTEMPTS + 1, now)).toBeNull();
  });
});
