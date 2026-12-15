/**
 * In-memory fake of a tiny message board, driven through the ScriptDriver
 * interface. Used by the unit tests; the integration test drives the same
 * shapes in a real Chromium against a loopback server.
 *
 * Variants of the compose page:
 *  - v1:        the page the script was authored on.
 *  - renamed:   same structure, the submit button reads "Publish" (text only).
 *  - healable:  the submit area is restructured and the button reads "Publish".
 *  - redesign:  a different page altogether.
 */
import type { Locator } from "../schema.js";
import type { ElementMatch, QueryOptions, ScriptDriver } from "../driver.js";

export type ComposeVariant = "v1" | "renamed" | "healable" | "redesign";

interface FakeElement {
  key: string;
  role?: string;
  name?: string;
  label?: string;
  text: string;
  css: string[];
  /** A form control / composer: ignored by evidence queries. */
  editable?: boolean;
  onClick?: () => void;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function feed(posts: Array<{ id: number; text: string }>): string {
  return posts.map((p) => `<article class="post" id="p${p.id}"><p>${esc(p.text)}</p></article>`).join("");
}

const HEADER = `<header class="top"><nav class="menu"><a href="/">Home</a><a href="/compose">New</a><a href="/about">About</a><a href="/help">Help</a><a href="/me">Me</a></nav></header>`;
const FOOTER = `<footer class="foot"><ul class="links"><li><a href="/t">Terms</a></li><li><a href="/p">Privacy</a></li><li><a href="/c">Contact</a></li></ul><p class="copy">fixture</p></footer>`;

export function composeHtml(variant: ComposeVariant, posts: Array<{ id: number; text: string }> = []): string {
  if (variant === "redesign") {
    return `<!doctype html><html><head><title>Board</title></head><body><div id="app"><div class="shell">
<aside class="rail"><ul><li><button>A</button></li><li><button>B</button></li><li><button>C</button></li><li><button>D</button></li></ul></aside>
<div class="grid"><div class="cell"><span></span><span></span></div><div class="cell"><img alt=""><span></span></div><div class="cell"><table><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table></div>
<div class="composer" contenteditable="true"></div><div class="cta" role="button">Send</div></div></div></div></body></html>`;
  }
  const button = variant === "v1" ? "Post" : "Publish";
  const actions =
    variant === "healable"
      ? `<div class="toolbar"><div class="group"><span class="icon"></span><button id="submit" type="submit">${button}</button></div><div class="group"><span class="count">0/280</span></div></div>`
      : `<div class="actions"><button id="submit" type="submit">${button}</button><span class="count">0/280</span></div>`;
  return `<!doctype html><html><head><title>Board</title></head><body>${HEADER}
<main class="content"><form id="compose-form" class="compose" method="post" action="/post">
<div class="field"><label for="message">Message</label><textarea id="message" name="message"></textarea></div>
<div class="field"><label for="topic">Topic</label><select id="topic" name="topic"><option value="general">General</option><option value="news">News</option></select></div>
<fieldset class="opts"><legend>Options</legend><label><input type="checkbox" name="notify"> Notify</label></fieldset>
${actions}</form>
<section class="feed">${feed(posts)}</section></main>${FOOTER}</body></html>`;
}

export function postHtml(post: { id: number; text: string } | undefined): string {
  const body = post ? `<article class="post" id="p${post.id}"><p>${esc(post.text)}</p></article>` : `<div class="error"><p>Something went wrong</p></div>`;
  return `<!doctype html><html><head><title>Post</title></head><body>${HEADER}<main class="content">${body}</main>${FOOTER}</body></html>`;
}

export interface FakeSiteOptions {
  origin?: string;
  variant?: ComposeVariant;
  /** The server accepts the submit but never stores the post (postcondition must fail). */
  dropPosts?: boolean;
}

export class FakeSite implements ScriptDriver {
  readonly origin: string;
  variant: ComposeVariant;
  dropPosts: boolean;
  posts: Array<{ id: number; text: string }> = [];
  /** Every submit the "server" received. */
  submits: string[] = [];
  /** Every driver call, in order ("goto /compose", "fill el:message", ...). */
  log: string[] = [];
  slept = 0;
  private url = "about:blank";
  private values = new Map<string, string>();

  constructor(opts: FakeSiteOptions = {}) {
    this.origin = opts.origin ?? "http://board.test";
    this.variant = opts.variant ?? "v1";
    this.dropPosts = opts.dropPosts ?? false;
  }

  private path(): string {
    return this.url.startsWith(this.origin) ? this.url.slice(this.origin.length) : this.url;
  }

  private elements(): FakeElement[] {
    const p = this.path();
    const posts = (list: Array<{ id: number; text: string }>): FakeElement[] =>
      list.map((x) => ({ key: `post:${x.id}`, role: "article", text: x.text, css: ["article.post", `#p${x.id}`] }));
    if (p === "/compose") {
      if (this.variant === "redesign") {
        return [
          { key: "el:composer", role: "textbox", name: "", text: "", css: [".composer"], editable: true },
          { key: "el:cta", role: "button", name: "Send", text: "Send", css: [".cta"] },
        ];
      }
      const name = this.variant === "v1" ? "Post" : "Publish";
      return [
        { key: "el:message", role: "textbox", name: "Message", label: "Message", text: this.values.get("el:message") ?? "", css: ["#message", "textarea"], editable: true },
        {
          key: "el:submit",
          role: "button",
          name,
          text: name,
          css: ["#submit", "button"],
          onClick: () => this.submit(),
        },
        ...posts(this.posts),
      ];
    }
    const m = /^\/post\/(\d+)$/.exec(p);
    if (m) return posts(this.posts.filter((x) => x.id === Number(m[1])));
    return [];
  }

  private submit(): void {
    const text = this.values.get("el:message") ?? "";
    this.submits.push(text);
    const id = this.submits.length;
    if (!this.dropPosts) this.posts.push({ id, text });
    this.values.delete("el:message");
    this.url = `${this.origin}/post/${id}`;
  }

  async goto(url: string): Promise<void> {
    this.log.push(`goto ${url.startsWith(this.origin) ? url.slice(this.origin.length) : url}`);
    this.url = url;
  }

  async currentUrl(): Promise<string> {
    return this.url;
  }

  async html(): Promise<string> {
    const p = this.path();
    if (p === "/compose") return composeHtml(this.variant, this.posts);
    const m = /^\/post\/(\d+)$/.exec(p);
    if (m) return postHtml(this.posts.find((x) => x.id === Number(m[1])));
    return "<!doctype html><html><body></body></html>";
  }

  async query(locator: Locator, opts: QueryOptions = {}): Promise<ElementMatch | null> {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const eq = (a: string | undefined, b: string, exact?: boolean) =>
      a !== undefined && (exact ? norm(a) === norm(b) : norm(a).toLowerCase().includes(norm(b).toLowerCase()));
    const found = this.elements().find((el) => {
      if (opts.evidence && el.editable) return false;
      let hit = false;
      if (locator.by === "css") hit = el.css.includes(locator.selector);
      else if (locator.by === "role") hit = el.role === locator.role && eq(el.name, locator.name, locator.exact);
      else if (locator.by === "label") hit = eq(el.label, locator.label, locator.exact);
      else if (locator.by === "text") hit = eq(el.text, locator.text, locator.exact);
      if (hit && opts.containsText !== undefined)
        hit = opts.exactText ? norm(el.text) === norm(opts.containsText) : norm(el.text).includes(norm(opts.containsText));
      return hit;
    });
    return found ? { handle: found.key, text: found.text } : null;
  }

  private el(handle: string): FakeElement {
    const el = this.elements().find((e) => e.key === handle);
    if (!el) throw new Error(`stale handle ${handle}`);
    return el;
  }

  async click(handle: string, _opts?: { commit?: boolean }): Promise<void> {
    this.log.push(`click ${handle}`);
    this.el(handle).onClick?.();
  }

  async fill(handle: string, text: string, opts: { clear: boolean; submit: boolean; commit?: boolean }): Promise<void> {
    this.log.push(`fill ${handle}`);
    this.el(handle);
    this.values.set(handle, opts.clear ? text : (this.values.get(handle) ?? "") + text);
  }

  async select(handle: string, value: string): Promise<void> {
    this.log.push(`select ${handle}`);
    this.values.set(handle, value);
  }

  async upload(handle: string): Promise<void> {
    this.log.push(`upload ${handle}`);
  }

  async scroll(direction: "up" | "down"): Promise<void> {
    this.log.push(`scroll ${direction}`);
  }

  async attribute(): Promise<string | null> {
    return null;
  }

  async sleep(ms: number): Promise<void> {
    this.slept += ms;
  }
}
