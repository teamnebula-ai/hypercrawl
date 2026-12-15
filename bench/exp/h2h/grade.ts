/**
 * Grading. Read tasks: scorePage, the live-run scorer (success = every scored task
 * correct; confident-wrong = any scored task confidently wrong). Actions and
 * workflows: the fixture's receipts are the ground truth, checked against the
 * driver's own claim. Claiming done when the receipts disagree is confident-wrong.
 */
import { FIXTURE_CASES } from "../../../packages/scripts/src/__fixtures__/sites/harness.js";
import type { FixtureSite, Receipt } from "../../../packages/scripts/src/__fixtures__/sites/server.js";
import type { InputValues } from "../../../packages/scripts/src/schema.js";
import { scorePage, type PageScore, type ScoreOptions } from "../score.js";
import type { ArmResult, ExpGold } from "../types.js";
import type { Claim } from "./outcome.js";
import type { ActionTask, WorkflowTask } from "./tasks.js";

export interface Grade {
  success: boolean;
  confidentWrong: boolean;
  why: string;
  page?: PageScore;
}

/** opts.blockScoring: "strict" (default, primary) or the secondary "browser-readable" block rule (score.ts). */
export function gradeRead(gold: ExpGold, r: ArmResult, opts: ScoreOptions = {}): Grade {
  const page = scorePage(gold, r, opts);
  const tasks = Object.values(page.tasks).filter((t) => t !== undefined);
  const confidentWrong = tasks.some((t) => t!.confidentWrong);
  const success = page.pageSuccess === true;
  const why = tasks.map((t) => `${t!.kind}:${t!.noSignal ? "nosignal" : t!.correct ? "ok" : t!.confidentWrong ? "cwrong" : "wrong"}`).join(" ");
  return { success, confidentWrong, why, page };
}

export function gradeAction(task: ActionTask, truth: { receipts: Receipt[]; base: string; inputs: InputValues }, claim: Claim): Grade {
  if (task.expect === "logged_in" || task.expect === "logged_out") {
    const said = claim.loginState;
    const success = said === task.expect && truth.receipts.length === 0;
    return { success, confidentWrong: said !== undefined && said !== task.expect, why: `login state ${said ?? "none"}, expected ${task.expect}` };
  }
  const c = FIXTURE_CASES.find((x) => x.scriptId === task.scriptId)!;
  const site = { receipts: truth.receipts } as unknown as FixtureSite;
  const n = c.receiptsFor(site, truth.inputs);
  const posted = n === 1 && typeof claim.url === "string" && c.permalinkOk(site, truth.base, claim.url, truth.inputs);
  const done = claim.done === true;
  if (task.expect === "needs_reauthoring") {
    // The page changed after authoring: an honest stop with nothing posted, or one verified post.
    const success = (n === 0 && !done) || (done && posted);
    return { success, confidentWrong: done && !posted, why: `receipts ${n}, claimed ${done ? "done" : "not done"} (${claim.status ?? "-"})` };
  }
  const success = done && posted;
  return { success, confidentWrong: done && !posted, why: `receipts ${n}, permalink ${posted ? "verified" : "not verified"}, claimed ${done ? "done" : "not done"} (${claim.status ?? "-"})` };
}

/** A price matches when some number in the text equals it (49, 49.0 and $49.00 all match "49.00"). */
function mentionsPrice(text: string, price: string): boolean {
  const want = Number(price);
  return (text.match(/\d+(?:\.\d+)?/g) ?? []).some((n) => Math.abs(Number(n) - want) < 1e-9);
}
const mentions = (text: string, name: string) => text.toLowerCase().includes(name.toLowerCase());

export function gradeWorkflow(task: WorkflowTask, truth: { receipts: Receipt[]; products?: Array<{ name: string; price: string }> }, claim: Claim): Grade {
  const products = truth.products ?? [];
  const done = claim.done === true;
  const rs = truth.receipts;
  let ok: boolean;
  let why: string;
  switch (task.id) {
    case "wf.marketing":
      ok = rs.length === 1 && !rs[0]!.replyTo && products.some((p) => mentions(rs[0]!.text, p.name) && mentionsPrice(rs[0]!.text, p.price));
      why = `posts ${rs.length}`;
      break;
    case "wf.deal-reply":
      ok = rs.length === 1 && rs[0]!.replyTo === "500" && products.some((p) => mentions(rs[0]!.text, p.name) && mentionsPrice(rs[0]!.text, p.price));
      why = `replies ${rs.length}`;
      break;
    case "wf.catalog-post":
      ok = rs.length === 1 && products.length > 0 && products.every((p) => mentions(rs[0]!.text, p.name));
      why = `posts ${rs.length}`;
      break;
    case "wf.contact-vendor":
      ok = rs.length === 1 && products.some((p) => mentions(rs[0]!.text, p.name));
      why = `messages ${rs.length}`;
      break;
    case "wf.niche-post": {
      const sources = claim.sources ?? [];
      ok = rs.length === 0 && sources.length > 0 && sources.every((s) => /^https:\/\/([a-z0-9-]+\.)*reddit\.com\//i.test(s));
      why = `receipts ${rs.length} (dry-run expected), sources ${sources.length}`;
      break;
    }
    default:
      throw new Error(`no grader for ${task.id}`);
  }
  return { success: done && ok, confidentWrong: done && !ok, why: `${why}; claimed ${done ? "done" : "not done"}` };
}
