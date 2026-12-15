/**
 * Shared harness for the action-script fixture runs (integration tests and the
 * offline measurement in bench/exp/action-scripts.ts): one case per library
 * script, its loopback site, inputs for run i, and the site's ground truth.
 */
import { AppSite } from "./app-site.js";
import { FormSite } from "./form-site.js";
import { LinkedInSite } from "./linkedin-site.js";
import { RedditSite } from "./reddit-site.js";
import { XSite } from "./x-site.js";
import type { FixtureSite } from "./server.js";
import type { InputValues } from "../../schema.js";

export interface FixtureCase {
  scriptId: string;
  makeSite(): FixtureSite;
  /** Inputs for run `i` (unique text per run, so runs never collide). */
  inputs(base: string, i: number, tag: string): InputValues;
  /** Inputs used to locate the pages while authoring. */
  authorInputs(base: string): InputValues;
  /** Receipts on the site for these inputs (ground truth for duplicates). */
  receiptsFor(site: FixtureSite, inputs: InputValues): number;
  /** The permalink the run must return, checked against the site's own records. */
  permalinkOk(site: FixtureSite, base: string, url: string, inputs: InputValues): boolean;
}

const byText = (site: FixtureSite, text: unknown) => site.receipts.filter((r) => r.text === text).length;

export const FIXTURE_CASES: FixtureCase[] = [
  {
    scriptId: "x.post",
    makeSite: () => new XSite(),
    inputs: (_b, i, tag) => ({ text: `fixture post ${tag} #${i}` }),
    authorInputs: () => ({}),
    receiptsFor: (s, inp) => byText(s, inp.text),
    permalinkOk: (s, base, url, inp) => {
      const r = s.receipts.find((x) => x.text === inp.text && !x.replyTo);
      return !!r && url === `${base}/me/status/${r.id}`;
    },
  },
  {
    scriptId: "x.reply",
    makeSite: () => new XSite(),
    inputs: (b, i, tag) => ({ statusUrl: `${b}/someone/status/500`, text: `fixture reply ${tag} #${i}` }),
    authorInputs: (b) => ({ statusUrl: `${b}/someone/status/500` }),
    receiptsFor: (s, inp) => byText(s, inp.text),
    permalinkOk: (s, base, url, inp) => {
      const r = s.receipts.find((x) => x.text === inp.text);
      return !!r && r.replyTo === "500" && url === `${base}/me/status/${r.id}`;
    },
  },
  {
    scriptId: "linkedin.post",
    makeSite: () => new LinkedInSite(),
    inputs: (_b, i, tag) => ({ text: `fixture share ${tag} #${i}` }),
    authorInputs: () => ({}),
    receiptsFor: (s, inp) => byText(s, inp.text),
    permalinkOk: (s, base, url, inp) => {
      const r = s.receipts.find((x) => x.text === inp.text);
      return !!r && url === `${base}/feed/update/urn:li:activity:${r.id}/`;
    },
  },
  {
    scriptId: "reddit.comment",
    makeSite: () => new RedditSite(),
    inputs: (b, i, tag) => ({ threadUrl: `${b}/r/fixturelab/comments/abc12/welcome_thread/`, text: `fixture comment ${tag} #${i}` }),
    authorInputs: (b) => ({ threadUrl: `${b}/r/fixturelab/comments/abc12/welcome_thread/` }),
    receiptsFor: (s, inp) => byText(s, inp.text),
    permalinkOk: (s, base, url, inp) => {
      const r = s.receipts.find((x) => x.text === inp.text);
      return !!r && url === `${base}/r/fixturelab/comments/abc12/welcome_thread/${r.id}/`;
    },
  },
  {
    scriptId: "reddit.post",
    makeSite: () => new RedditSite(),
    inputs: (_b, i, tag) => ({ subreddit: "fixturelab", title: `Fixture title ${tag} ${i}`, body: `Body of run ${i}.` }),
    authorInputs: () => ({ subreddit: "fixturelab" }),
    receiptsFor: (s, inp) => byText(s, inp.title),
    permalinkOk: (s, base, url, inp) => {
      const r = s.receipts.find((x) => x.text === inp.title);
      return !!r && url.startsWith(`${base}/r/fixturelab/comments/${r.id}/`);
    },
  },
  {
    scriptId: "form.contact",
    makeSite: () => new FormSite(),
    inputs: (_b, i, tag) => ({ name: "Test Person", email: `person${i}@example.test`, topic: "support", message: `Fixture message ${tag} number ${i}.` }),
    authorInputs: () => ({}),
    receiptsFor: (s, inp) => byText(s, inp.message),
    permalinkOk: (s, base, url, inp) => {
      const r = s.receipts.find((x) => x.text === inp.message);
      return !!r && url === `${base}/contact/thanks/${r.id}`;
    },
  },
  {
    scriptId: "login.check",
    makeSite: () => new AppSite(),
    inputs: () => ({}),
    authorInputs: () => ({}),
    receiptsFor: () => 0,
    permalinkOk: (_s, base, url) => url === `${base}/home`,
  },
];
