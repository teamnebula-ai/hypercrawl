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

  it("matches the RFC 4231 HMAC-SHA256 test vector", () => {
    expect(sign("Hi There", "\x0b".repeat(20))).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
    );
  });

  it("signs the exact body bytes rather than normalized JSON", () => {
    expect(sign('{"event":"run.succeeded"}', "test-secret")).not.toBe(
      sign('{ "event": "run.succeeded" }\n', "test-secret")
    );
  });

  it("signs Unicode bodies as UTF-8 bytes", () => {
    expect(sign("snow ☃\n", "test-secret")).toBe(
      "2db33d7c950cbbb643313f230bfcfcd6b5f361563eafa8e32345e3d8685aed59"
    );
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

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "returns null for unusable attempt number %s", (attempts) => {
      expect(nextAttemptAt(attempts, now)).toBeNull();
    }
  );

  it("uses elapsed milliseconds across a timezone transition without changing the clock", () => {
    const before = new Date("2026-03-08T01:59:30-08:00");
    expect(nextAttemptAt(1, before)?.toISOString()).toBe("2026-03-08T10:00:30.000Z");
    expect(before.toISOString()).toBe("2026-03-08T09:59:30.000Z");
  });
});
