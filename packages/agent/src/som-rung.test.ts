/**
 * @hypercrawl/agent — som-rung.test.ts
 *
 * The SoM rung loop with injected page + model fakes (no browser, no vision call):
 * finish, act-then-finish (the click drives the resolved ref), the two fallthrough
 * signals (no markable elements / out-of-range mark), and the max_steps block.
 */

import { describe, it, expect } from "vitest";
import {
  runSomRung,
  type SomRungPage,
  type SomModel,
  type SomModelReply,
} from "./som-rung.js";
import type { ElementRef } from "@hypercrawl/browser";

function el(ref: string): ElementRef {
  return { ref, role: "button", name: ref, x: 100, y: 50, w: 40, h: 20 };
}

class FakePage implements SomRungPage {
  public clicks: string[] = [];
  constructor(private readonly elements: ElementRef[]) {}
  async snapshotElements(): Promise<ElementRef[]> {
    return this.elements;
  }
  async clickRef(ref: string): Promise<void> {
    this.clicks.push(ref);
  }
  async evaluate(): Promise<unknown> {
    return undefined;
  }
  async screenshotPng(): Promise<Buffer> {
    return Buffer.from("PNG");
  }
}

/** A model that returns a scripted queue of replies (finishes when it runs dry). */
function scriptedModel(replies: SomModelReply[]): SomModel {
  let i = 0;
  return async () => replies[i++] ?? { kind: "finish", data: null };
}

describe("runSomRung", () => {
  it("finishes with the model's data on the first step", async () => {
    const page = new FakePage([el("e1"), el("e2")]);
    const res = await runSomRung(page, scriptedModel([{ kind: "finish", data: { price: 9 } }]));
    expect(res).toEqual({ kind: "finished", data: { price: 9 }, steps: 1, usdSpent: 0 });
    expect(page.clicks).toEqual([]);
  });

  it("acts on the chosen mark's ref, then finishes on the next step", async () => {
    const page = new FakePage([el("e1"), el("e2")]);
    const res = await runSomRung(
      page,
      scriptedModel([{ kind: "act", mark: 2 }, { kind: "finish", data: "done" }]),
    );
    expect(res.kind).toBe("finished");
    expect(page.clicks).toEqual(["e2"]); // mark 2 -> element e2
  });

  it("falls through when there are no markable elements (-> vision rung 5)", async () => {
    const page = new FakePage([]);
    const res = await runSomRung(page, scriptedModel([{ kind: "act", mark: 1 }]));
    expect(res).toEqual({ kind: "fallthrough", reason: "no_markable_elements", steps: 1, usdSpent: 0 });
  });

  it("falls through when the model picks an out-of-range mark", async () => {
    const page = new FakePage([el("e1")]);
    const res = await runSomRung(page, scriptedModel([{ kind: "act", mark: 9 }]));
    expect(res).toEqual({ kind: "fallthrough", reason: "no_valid_mark", steps: 1, usdSpent: 0 });
    expect(page.clicks).toEqual([]);
  });

  it("blocks at max_steps when the model never finishes", async () => {
    const page = new FakePage([el("e1")]);
    const model: SomModel = async () => ({ kind: "act", mark: 1 }); // never finishes
    const res = await runSomRung(page, model, { maxSteps: 3 });
    expect(res).toEqual({ kind: "blocked", reason: "max_steps", steps: 3, usdSpent: 0 });
    expect(page.clicks).toEqual(["e1", "e1", "e1"]);
  });
});

describe("runSomRung — cost accounting (W4)", () => {
  it("sums per-step model USD into usdSpent", async () => {
    const page = new FakePage([el("e1")]);
    const res = await runSomRung(
      page,
      scriptedModel([
        { kind: "act", mark: 1, costUsd: 0.02 },
        { kind: "finish", data: { price: 9 }, costUsd: 0.03 },
      ]),
    );
    expect(res.kind).toBe("finished");
    expect(res.usdSpent).toBeCloseTo(0.05);
  });

  it("stops with blocked/max_usd once the remaining budget is spent", async () => {
    const page = new FakePage([el("e1")]);
    let calls = 0;
    const model: SomModel = async () => {
      calls++;
      return { kind: "act", mark: 1, costUsd: 0.1 };
    };
    const res = await runSomRung(page, model, { maxSteps: 10, maxUsd: 0.25 });
    expect(res).toMatchObject({ kind: "blocked", reason: "max_usd", steps: 3 });
    expect(calls).toBe(3);
    expect(res.usdSpent).toBeCloseTo(0.3);
  });

  it("attaches the spend so far to a thrown page/model error", async () => {
    const page = new FakePage([el("e1")]);
    let i = 0;
    const model: SomModel = async () => {
      if (i++ === 0) return { kind: "act", mark: 1, costUsd: 0.04 };
      throw new Error("model exploded");
    };
    const err = await runSomRung(page, model).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { costUsd?: number }).costUsd).toBeCloseTo(0.04);
  });
});
