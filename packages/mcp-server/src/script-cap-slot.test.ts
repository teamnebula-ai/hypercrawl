/**
 * Which failed script calls keep their daily-cap slot (Phase 8 C4).
 *
 * The rule, from the receipts design (packages/scripts idempotency.ts) and the Phase 7
 * review: the cap counts irreversible actions that may have happened.
 *  - A failure AFTER an irreversible step was attempted keeps the slot (and the
 *    idempotency claim): something may have been posted.
 *  - A failure BEFORE anything irreversible happened (an error known to come before the
 *    press: a pacing refusal, a target that would not take the press) releases it, as it
 *    releases the claim.
 *
 * Covered in memory and opt-in on a migrated Postgres (HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL, tenant "A"), where the receipts
 * table is the history.
 */
import { afterAll, describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore, runScript, ScriptSchema, type IdempotencyStore, type Script } from "@hypercrawl/scripts";
import { PacingRefusedError } from "@hypercrawl/browser";
import { FakeSite } from "../../scripts/src/__fixtures__/fake-site.js";
import { postScript } from "../../scripts/src/__fixtures__/post-script.js";
import { InMemoryActionHistory, pgActionHistory, scriptActionPolicy, type ActionHistory } from "./script-policy.js";
import { pgTenantRunner, tenantReceiptStore } from "./script-receipts.js";

const CAP_ONE = { HYPERCRAWL_SCRIPT_DAILY_CAP: "1", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" };
let seq = 0;
const uniqueId = () => `board.test:post:${Date.now()}-${++seq}`;

/** The fixture post script (one irreversible press). */
const onePress = (id = uniqueId()): Script => ScriptSchema.parse({ ...postScript(), id });

/** The post script with a second irreversible press on the same page right after the first. */
function twoPress(id = uniqueId()): Script {
  const base = postScript();
  const steps = base.steps!;
  const at = steps.findIndex((s) => s.id === "submit");
  const confirm = { id: "confirm", kind: "click", irreversible: true, target: [{ by: "css", selector: "#submit" }], timeoutMs: 2000 };
  return ScriptSchema.parse({ ...base, id, steps: [...steps.slice(0, at + 1), confirm, ...steps.slice(at + 1)] });
}

/** A site whose first submit press throws `err` before anything is pressed. */
function refusingFirstPress(err: Error): FakeSite {
  const site = new FakeSite();
  const click = site.click.bind(site);
  let presses = 0;
  site.click = async (h, o) => {
    if (h === "el:submit" && presses++ === 0) throw err;
    return click(h, o);
  };
  return site;
}

/**
 * A site where the first submit press posts and stays on the compose page, and the second
 * (the script's confirm press) is refused before anything is pressed.
 */
function postsThenRefusesSecondPress(): FakeSite {
  const site = new FakeSite();
  const click = site.click.bind(site);
  let presses = 0;
  site.click = async (h, o) => {
    if (h !== "el:submit") return click(h, o);
    if (presses++ === 0) {
      await click(h, o);
      await site.goto(`${site.origin}/compose`);
      return;
    }
    throw new Error("click: target is covered; nothing was pressed");
  };
  return site;
}

const refusal = () =>
  new PacingRefusedError({ code: "pacing_refused", reason: "quiet_hours", account: "acct", nextAllowedAt: "2026-12-14T07:00:00.000Z", message: "quiet hours" });

interface Rig {
  scope: string;
  store: () => IdempotencyStore;
  history: () => ActionHistory;
}

function cases(name: string, rig: Rig) {
  const policy = () => scriptActionPolicy({ env: CAP_ONE, history: rig.history() });

  describe(name, () => {
    it("a failure after an irreversible press was attempted keeps the slot and the claim (no second post on retry)", async () => {
      const p = policy();
      const store = rig.store();
      const script = twoPress();
      const site = postsThenRefusesSecondPress();
      const r1 = await runScript(script, { text: "first" }, { driver: site, mode: "confirm", store, scope: rig.scope, policy: p });
      expect(r1.status).toBe("failed");
      if (r1.status === "failed") expect(r1.irreversiblePerformed).toBe(true);
      expect(site.submits).toEqual(["first"]);

      // The same inputs again, on a page that does not show the earlier post: never re-posted.
      const again = new FakeSite();
      const retry = await runScript(script, { text: "first" }, { driver: again, mode: "confirm", store, scope: rig.scope, policy: p });
      expect(retry.status).toBe("duplicate");
      expect(again.submits).toEqual([]);

      // The cap of 1 is used up: another post is refused by the policy.
      const other = new FakeSite();
      const r2 = await runScript(script, { text: "second" }, { driver: other, mode: "confirm", store, scope: rig.scope, policy: p });
      expect(r2.status).toBe("failed");
      if (r2.status === "failed") expect(r2.failure.kind).toBe("policy_blocked");
      expect(other.submits).toEqual([]);
    });

    it("a press that throws an unknown error (it may have taken effect) keeps the slot", async () => {
      const p = policy();
      const store = rig.store();
      const script = onePress();
      const r1 = await runScript(script, { text: "first" }, { driver: refusingFirstPress(new Error("Target closed")), mode: "confirm", store, scope: rig.scope, policy: p });
      expect(r1.status).toBe("failed");
      if (r1.status === "failed") expect(r1.irreversiblePerformed).toBe(true);
      const r2 = await runScript(script, { text: "second" }, { driver: new FakeSite(), mode: "confirm", store, scope: rig.scope, policy: p });
      expect(r2.status).toBe("failed");
      if (r2.status === "failed") expect(r2.failure.kind).toBe("policy_blocked");
    });

    it("a failure before anything irreversible happened releases the slot", async () => {
      const p = policy();
      const store = rig.store();
      const script = onePress();
      for (const err of [refusal(), new Error("click: target is covered; nothing was pressed")]) {
        const site = refusingFirstPress(err);
        const r1 = await runScript(script, { text: `refused ${err.message}` }, { driver: site, mode: "confirm", store, scope: rig.scope, policy: p });
        expect(r1.status).toBe("failed");
        if (r1.status === "failed") expect(r1.irreversiblePerformed).toBe(false);
        expect(site.submits).toEqual([]);
      }
      // Nothing was posted, so the cap of 1 still allows one post.
      const ok = new FakeSite();
      const r2 = await runScript(script, { text: "posted" }, { driver: ok, mode: "confirm", store, scope: rig.scope, policy: p });
      expect(r2.status).toBe("succeeded");
      expect(ok.submits).toEqual(["posted"]);
    });
  });
}

cases("in memory, with a receipts store", { scope: "t", store: () => new InMemoryIdempotencyStore(), history: () => new InMemoryActionHistory() });

const PG = process.env.HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL;
describe.skipIf(!PG)("Postgres receipts as the history (opt-in)", () => {
  if (PG) process.env.DATABASE_URL = PG;
  afterAll(async () => {
    const { closeAppDb } = await import("@hypercrawl/db");
    await closeAppDb();
  });
  cases("on the receipts table", { scope: "A", store: () => tenantReceiptStore(pgTenantRunner), history: () => pgActionHistory(pgTenantRunner) });
});
