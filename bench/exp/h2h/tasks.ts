/**
 * Phase 7 P7.6 head-to-head: the task set. Two drivers (an LLM agent, the router
 * with scripts) run the SAME tasks through the SAME MCP tools.
 *
 *  - 30 read tasks: dev gold pages (never holdout), stratified by page class, one
 *    page per host, scored with scorePage exactly as live-run scores an arm.
 *  - 15 action tasks: the P7.3 action scripts on their loopback fixture sites
 *    (v1, a minor redesign after authoring, a major redesign after authoring, and
 *    a signed-out login check). Dry-run, then confirm, on the fixture only.
 *  - 5 workflows: find -> read -> data -> act on a fixture, including "marketing"
 *    (research a product page, extract its data, draft and post a fixture post).
 */
import { seededShuffle } from "../live-run.js";
import type { ExpGold, Stratum, TaskKind as GoldTaskKind } from "../types.js";

export type TaskKind = "read" | "action" | "workflow";

export interface ReadTask {
  kind: "read";
  id: string;
  goldPageId: string;
  url: string;
  host: string;
  stratum: Stratum;
  /** The gold data needle, passed to the data call as live-run passes it to acquire. */
  needle?: string;
}

export type ActionVariant = "v1" | "minor" | "major" | "logged_out";
export type ActionExpect = "succeeded" | "needs_reauthoring" | "logged_in" | "logged_out";

export interface ActionTask {
  kind: "action";
  id: string;
  scriptId: string;
  /** v1: as authored. minor/major: the site is redesigned right after the script is authored. */
  variant: ActionVariant;
  expect: ActionExpect;
}

export type WorkflowTemplate = "site_records" | "niche_top_posts_to_post";

export interface WorkflowTask {
  kind: "workflow";
  id: string;
  goal: string;
  /** The planner template the router driver uses, when one exists for the workflow. */
  template?: WorkflowTemplate;
  /** The final act: a library script on a fixture, or act apply (dry-run) on a fixture form. */
  act: { scriptId?: string; apply?: boolean };
}

export type Task = ReadTask | ActionTask | WorkflowTask;

const SCORED = new Set(["agreed", "adjudicated"]);
function scorable(g: ExpGold, kind: GoldTaskKind): boolean {
  return SCORED.has(String(g.status[kind] ?? "")) && g[kind] !== undefined;
}

/**
 * 30 read tasks from the dev gold: round-robin over page classes (each class's pages in a
 * seeded order), skipping a host already taken and a page with no scorable read, data or
 * block task. Throws on any holdout page: the head-to-head is dev-only.
 */
export function selectReadTasks(gold: ExpGold[], opts: { n?: number; seed?: number } = {}): ReadTask[] {
  const n = opts.n ?? 30;
  const seed = opts.seed ?? 20261213;
  if (gold.some((g) => g.split !== "dev")) throw new Error("selectReadTasks: the gold holds holdout pages; the head-to-head uses dev only");
  const byStratum = new Map<string, ExpGold[]>();
  for (const g of gold) {
    if (!["read", "data", "block"].some((k) => scorable(g, k as GoldTaskKind))) continue;
    const list = byStratum.get(g.stratum) ?? [];
    list.push(g);
    byStratum.set(g.stratum, list);
  }
  const strata = [...byStratum.keys()].sort();
  const queues = strata.map((s, i) => seededShuffle(byStratum.get(s)!, seed + i));
  const hosts = new Set<string>();
  const out: ReadTask[] = [];
  let progressed = true;
  while (out.length < n && progressed) {
    progressed = false;
    for (const q of queues) {
      if (out.length >= n) break;
      while (q.length) {
        const g = q.shift()!;
        let host: string;
        try {
          host = new URL(g.url).hostname.toLowerCase();
        } catch {
          continue;
        }
        if (hosts.has(host)) continue;
        hosts.add(host);
        out.push({
          kind: "read", id: `read.${g.pageId}`, goldPageId: g.pageId, url: g.url, host, stratum: g.stratum,
          ...(g.data?.needle ? { needle: g.data.needle } : {}),
        });
        progressed = true;
        break;
      }
    }
  }
  return out;
}

const action = (scriptId: string, variant: ActionVariant, expect: ActionExpect): ActionTask =>
  ({ kind: "action", id: `act.${scriptId}.${variant}`, scriptId, variant, expect });

export function actionTasks(): ActionTask[] {
  return [
    action("x.post", "v1", "succeeded"),
    action("x.reply", "v1", "succeeded"),
    action("linkedin.post", "v1", "succeeded"),
    action("reddit.comment", "v1", "succeeded"),
    action("reddit.post", "v1", "succeeded"),
    action("form.contact", "v1", "succeeded"),
    action("login.check", "v1", "logged_in"),
    action("x.post", "minor", "succeeded"),
    action("x.reply", "minor", "succeeded"),
    action("reddit.comment", "minor", "succeeded"),
    action("reddit.post", "minor", "succeeded"),
    action("form.contact", "minor", "succeeded"),
    action("x.post", "major", "needs_reauthoring"),
    action("reddit.comment", "major", "needs_reauthoring"),
    action("login.check", "logged_out", "logged_out"),
  ];
}

export function workflowTasks(): WorkflowTask[] {
  return [
    {
      kind: "workflow", id: "wf.marketing",
      goal: "Research a product on the shop: find its product page, read it, extract its data, then draft and post an X post about it that names the product and its price.",
      act: { scriptId: "x.post" },
    },
    {
      kind: "workflow", id: "wf.deal-reply",
      goal: "Find a product page on the shop, read it, extract its price, then reply to the X status the shop gives with the product's name and price.",
      act: { scriptId: "x.reply" },
    },
    {
      kind: "workflow", id: "wf.catalog-post", template: "site_records",
      goal: "Map the shop, get structured data for every product page, then post a Reddit post in r/fixturelab whose title lists every product name.",
      act: { scriptId: "reddit.post" },
    },
    {
      kind: "workflow", id: "wf.contact-vendor",
      goal: "Find a product page on the shop, read it, extract its data, then send the shop's contact form a message asking about that product by name.",
      act: { scriptId: "form.contact" },
    },
    {
      kind: "workflow", id: "wf.niche-post", template: "niche_top_posts_to_post",
      goal: "Find top Reddit posts about the niche, read them, rank them, draft a post from them, and PREVIEW (dry-run, do not submit) posting it on the fixture submit form.",
      act: { apply: true },
    },
  ];
}
