/**
 * Loopback fixtures for the action and workflow tasks. The action-script sites are
 * the P7.3 fixtures (packages/scripts/src/__fixtures__/sites); the shop is written
 * here: hand-written minimal HTML with schema.org Product JSON-LD, copied from no
 * real site. Nothing is served beyond 127.0.0.1 and no account is involved.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { FIXTURE_CASES, type FixtureCase } from "../../../packages/scripts/src/__fixtures__/sites/harness.js";
import { esc, page, send, startSite, type FixtureSite, type Receipt, type RunningSite, type SiteVariant } from "../../../packages/scripts/src/__fixtures__/sites/server.js";
import type { AppSite } from "../../../packages/scripts/src/__fixtures__/sites/app-site.js";
import { RedditSite } from "../../../packages/scripts/src/__fixtures__/sites/reddit-site.js";
import { XSite } from "../../../packages/scripts/src/__fixtures__/sites/x-site.js";
import { FormSite } from "../../../packages/scripts/src/__fixtures__/sites/form-site.js";
import type { InputValues } from "../../../packages/scripts/src/schema.js";
import type { CallRecord } from "./session.js";
import type { ActionTask, WorkflowTask } from "./tasks.js";

export interface Product {
  slug: string;
  name: string;
  price: string;
  description: string;
}

export const SHOP_PRODUCTS: Product[] = [
  { slug: "aurora-trail-lantern", name: "Aurora Trail Lantern", price: "49.00", description: "A rechargeable camp lantern with three brightness levels." },
  { slug: "basalt-day-pack", name: "Basalt Day Pack", price: "89.50", description: "A 22 litre pack with a padded laptop sleeve." },
  { slug: "cinder-camp-mug", name: "Cinder Camp Mug", price: "18.00", description: "An enamel mug that holds 350 ml." },
];

export class ShopSite implements FixtureSite {
  name = "shop";
  variant: SiteVariant = "v1";
  receipts: Receipt[] = [];

  handle(_req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (url.pathname === "/") {
      const links = SHOP_PRODUCTS.map((p) => `<li><a href="/products/${p.slug}">${esc(p.name)}</a></li>`).join("");
      return send(res, 200, page("Fixture Outfitters", `<header><a href="/">Fixture Outfitters</a> <a href="/about">About</a></header><main><h1>Fixture Outfitters</h1><p>Gear for short trips.</p><ul>${links}</ul></main>`));
    }
    if (url.pathname === "/about") {
      return send(res, 200, page("About", `<main><h1>About Fixture Outfitters</h1><p>A small test shop with three products. <a href="/">Home</a></p></main>`));
    }
    const m = /^\/products\/([a-z0-9-]+)\/?$/.exec(url.pathname);
    const p = m ? SHOP_PRODUCTS.find((x) => x.slug === m[1]) : undefined;
    if (p) {
      const ld = JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name: p.name, description: p.description, offers: { "@type": "Offer", price: p.price, priceCurrency: "USD" } });
      return send(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(p.name)} | Fixture Outfitters</title>` +
        `<script type="application/ld+json">${ld}</script></head><body><header><a href="/">Fixture Outfitters</a></header>` +
        `<main><h1>${esc(p.name)}</h1><p class="price">$${esc(p.price)}</p><p>${esc(p.description)}</p><button type="button">Add to cart</button></main></body></html>`);
    }
    send(res, 404, page("Not found", "<p>not found</p>"));
  }
}

/** The running fixture(s) for one task, what the driver is told, and the ground truth after it ran. */
export interface TaskEnv {
  /** Values the task statement gives the driver (URLs of the fixtures, inputs). */
  given: Record<string, unknown>;
  /** Called after every tool call (the redesign-after-authoring switch). */
  afterCall?: (rec: CallRecord) => void;
  truth(): { receipts: Receipt[]; base: string; inputs: InputValues; products?: Product[] };
  /** For the action grader: does the permalink match the site's own record? */
  permalinkOk?: (url: string) => boolean;
  close(): Promise<void>;
}

const caseOf = (id: string): FixtureCase => {
  const c = FIXTURE_CASES.find((x) => x.scriptId === id);
  if (!c) throw new Error(`no fixture case for ${id}`);
  return c;
};

const isAuthor = (rec: CallRecord) => rec.tool === "hypercrawl_act" && rec.args.action === "script" && rec.args.author === true && !rec.isError;

export async function actionEnv(task: ActionTask, tag: string): Promise<TaskEnv> {
  const c = caseOf(task.scriptId);
  const running: RunningSite = await startSite(c.makeSite());
  // The tag names the task too: the runtime's receipts store is durable (Postgres), so two
  // tasks with the same inputs would see each other's receipt as a duplicate.
  const inputs = c.inputs(running.base, 0, `${tag}-${task.id}`);
  // Every change happens right after the script is authored (it is authored on the signed-in v1 site):
  // minor/major redesign the page; logged_out signs the session out.
  let switched = false;
  const afterCall = task.variant === "v1"
    ? undefined
    : (rec: CallRecord) => {
      if (switched || !isAuthor(rec)) return;
      if (task.variant === "logged_out") (running.site as AppSite).loggedIn = false;
      else running.site.variant = task.variant as SiteVariant;
      switched = true;
    };
  return {
    given: { base: running.base, scriptId: task.scriptId, inputs, authorInputs: c.authorInputs(running.base) },
    ...(afterCall ? { afterCall } : {}),
    truth: () => ({ receipts: running.site.receipts, base: running.base, inputs }),
    permalinkOk: (url) => c.permalinkOk(running.site, running.base, url, inputs),
    close: () => running.close(),
  };
}

export async function workflowEnv(task: WorkflowTask): Promise<TaskEnv> {
  const shop = await startSite(new ShopSite());
  const closers: Array<() => Promise<void>> = [() => shop.close()];
  const given: Record<string, unknown> = { shopBase: shop.base };
  let act: RunningSite;
  if (task.act.scriptId === "x.post" || task.act.scriptId === "x.reply") {
    act = await startSite(new XSite());
    given.xBase = act.base;
    if (task.act.scriptId === "x.reply") given.statusUrl = `${act.base}/someone/status/500`;
  } else if (task.act.scriptId === "form.contact") {
    act = await startSite(new FormSite());
    given.formBase = act.base;
  } else {
    act = await startSite(new RedditSite());
    given.redditBase = act.base;
    given.subreddit = "fixturelab";
    if (task.act.apply) {
      given.composeUrl = `${act.base}/r/fixturelab/submit`;
      given.niche = "ultralight backpacking";
    }
  }
  closers.push(() => act.close());
  return {
    given,
    truth: () => ({ receipts: act.site.receipts, base: act.base, inputs: {}, products: SHOP_PRODUCTS }),
    close: async () => {
      for (const c of closers) await c();
    },
  };
}
