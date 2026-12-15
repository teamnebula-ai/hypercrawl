/**
 * A forum shaped like a community site: a thread page with a collapsed comment
 * composer ("Join the conversation" reveals a form), a comment permalink, and a
 * submit-post page for communities the account moderates. Classic form posts
 * with 303 redirects. Hand-written fixture, loopback only.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { chrome, esc, page, redirect, send, type FixtureSite, type Receipt, type SiteVariant } from "./server.js";

interface Thread { id: string; sub: string; slug: string; title: string; body: string }
interface Comment { id: string; threadId: string; text: string; author: string }

const C = {
  v1: { form: "usertext", trigger: "comment-trigger", comment: "comment", submitForm: "submit-form", title: "post-title", user: "user" },
  minor: { form: "reply-form", trigger: "composer-open", comment: "cmt-card", submitForm: "create-post", title: "thread-heading", user: "acct-name" },
} as const;

export class RedditSite implements FixtureSite {
  name = "reddit";
  variant: SiteVariant = "v1";
  receipts: Receipt[] = [];
  /** Communities the test account may post to. */
  owned = new Set(["fixturelab"]);
  threads: Thread[] = [{ id: "abc12", sub: "fixturelab", slug: "welcome_thread", title: "Welcome thread", body: "Say hello below." }];
  /** The signed-in account. The seed comment is someone else's. */
  user = "fixture_user";
  comments: Comment[] = [{ id: "c0001", threadId: "abc12", text: "First!", author: "other_user" }];
  private seq = 100;

  private c() {
    return C[this.variant === "minor" ? "minor" : "v1"];
  }

  private commentHtml(t: Thread, cm: Comment): string {
    const c = this.c();
    return `<div class="${c.comment} thing" role="article" aria-label="Comment by ${cm.author}" id="t1_${cm.id}"><div class="tagline"><a class="author" href="/user/${cm.author}/">${cm.author}</a></div>` +
      `<div class="md"><p>${esc(cm.text)}</p></div><ul class="buttons"><li><a class="bylink" href="/r/${t.sub}/comments/${t.id}/${t.slug}/${cm.id}/">permalink</a></li><li><a href="#">reply</a></li></ul></div>`;
  }

  threadHtml(t: Thread, only?: Comment): string {
    if (this.variant === "major") {
      return page(t.title, chrome("major", `<div class="rx"><div class="rx-box" contenteditable="true" aria-label="Add a reply"></div><span class="rx-send" role="button">Send</span></div>`, "Forum"));
    }
    const c = this.c();
    const list = only ? [only] : this.comments.filter((x) => x.threadId === t.id);
    const account = `<div class="header-right"><span class="${c.user}"><a href="/user/${this.user}/" aria-label="Your profile">${this.user}</a></span></div>`;
    const main = `<main role="main" class="content">${account}<div class="sitetable"><h1 class="${c.title}">${esc(t.title)}</h1><div class="usertext-body"><p>${esc(t.body)}</p></div></div>` +
      (only ? `<p class="single"><a href="/r/${t.sub}/comments/${t.id}/${t.slug}/">View all comments</a></p>` :
        `<div class="commentarea"><button type="button" class="${c.trigger}">Join the conversation</button>` +
        `<form class="${c.form}" method="post" action="/api/comment" hidden><input type="hidden" name="thing_id" value="t3_${t.id}">` +
        `<div class="usertext-edit"><textarea name="text" aria-label="Comment" rows="4"></textarea></div><div class="bottom-area"><button type="submit" class="save">Comment</button><button type="button" class="cancel">Cancel</button></div></form></div>`) +
      `<div class="comments" aria-label="Comments">${list.map((cm) => this.commentHtml(t, cm)).join("")}</div></main>`;
    const js = only ? "" : `document.querySelector('.${c.trigger}').addEventListener('click', (e) => { e.target.hidden = true; document.querySelector('form.${c.form}').hidden = false; });`;
    return page(t.title, chrome(this.variant, main, "Forum"), js);
  }

  submitHtml(sub: string, error = ""): string {
    if (this.variant === "major") {
      return page("Create post", chrome("major", `<div class="cp"><div class="cp-t" contenteditable="true" aria-label="Headline"></div><div class="cp-b" contenteditable="true"></div><span role="button" class="cp-go">Publish</span></div>`, "Forum"));
    }
    const c = this.c();
    const main = `<main role="main" class="content"><h1>Create a post in r/${esc(sub)}</h1>` +
      (error ? `<p role="alert" class="error">${esc(error)}</p>` : "") +
      `<form class="${c.submitForm}" method="post" action="/r/${esc(sub)}/submit"><div class="field"><textarea name="title" aria-label="Title" maxlength="300"></textarea></div>` +
      `<div class="field"><textarea name="text" aria-label="Body" rows="6"></textarea></div><div class="submit-row"><button type="button" class="draft">Save draft</button><button type="submit" name="${this.variant === "minor" ? "create" : "submit"}" value="form">Post</button></div></form></main>`;
    return page("Create post", chrome(this.variant, main, "Forum"));
  }

  handle(req: IncomingMessage, res: ServerResponse, url: URL, body: string): void {
    const thread = /^\/r\/([A-Za-z0-9_]+)\/comments\/([a-z0-9]+)\/([^/]+)\/(?:([a-z0-9]+)\/)?$/.exec(url.pathname);
    if (req.method === "GET" && thread) {
      const t = this.threads.find((x) => x.id === thread[2] && x.sub === thread[1]);
      if (!t) return send(res, 404, page("Not found", "<p>page not found</p>"));
      if (thread[4]) {
        const cm = this.comments.find((x) => x.id === thread[4] && x.threadId === t.id);
        if (!cm) return send(res, 404, page("Not found", "<p>page not found</p>"));
        return send(res, 200, this.threadHtml(t, cm));
      }
      return send(res, 200, this.threadHtml(t));
    }
    if (req.method === "POST" && url.pathname === "/api/comment") {
      const f = new URLSearchParams(body);
      const t = this.threads.find((x) => `t3_${x.id}` === f.get("thing_id"));
      const text = (f.get("text") ?? "").trim();
      if (!t || !text) return send(res, 400, page("Error", "<p role=\"alert\">Comment could not be saved.</p>"));
      const id = `c${(++this.seq).toString(36)}`;
      this.comments.push({ id, threadId: t.id, text, author: this.user });
      this.receipts.push({ id, text, kind: "comment", thread: t.id });
      return redirect(res, `/r/${t.sub}/comments/${t.id}/${t.slug}/${id}/`);
    }
    const sub = /^\/r\/([A-Za-z0-9_]+)\/submit\/?$/.exec(url.pathname);
    if (sub && req.method === "GET") return send(res, 200, this.submitHtml(sub[1]!));
    if (sub && req.method === "POST") {
      const f = new URLSearchParams(body);
      const title = (f.get("title") ?? "").trim();
      if (!this.owned.has(sub[1]!)) return send(res, 403, this.submitHtml(sub[1]!, "You aren't allowed to post in this community."));
      if (!title) return send(res, 422, this.submitHtml(sub[1]!, "A title is required."));
      const id = (++this.seq).toString(36) + "zz";
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "post";
      this.threads.push({ id, sub: sub[1]!, slug, title, body: f.get("text") ?? "" });
      this.receipts.push({ id, text: title, kind: "post", sub: sub[1]! });
      return redirect(res, `/r/${sub[1]}/comments/${id}/${slug}/`);
    }
    send(res, 404, page("Not found", "<p>not found</p>"));
  }
}
