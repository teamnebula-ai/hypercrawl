/**
 * A microblog shaped like a timeline service: a home composer (contenteditable,
 * Post button enabled by input), a toast with a "View" link after posting, a
 * status permalink, and a thread page with an inline reply composer.
 * Hand-written; the test ids are the names a script would target, nothing more.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { chrome, esc, json, page, send, type FixtureSite, type Receipt, type SiteVariant } from "./server.js";

interface Post {
  id: string;
  handle: string;
  text: string;
  replyTo?: string;
}

const T = {
  v1: { editor: "tweetTextarea_0", button: "tweetButtonInline", tweet: "tweet", toast: "toast", box: "compose-box", btnClass: "post-btn", tl: "timeline", profile: "AppTabBar_Profile_Link" },
  minor: { editor: "composer-input", button: "composer-submit", tweet: "post-card", toast: "snackbar", box: "composer-v2", btnClass: "cta-primary", tl: "stream", profile: "nav-profile" },
} as const;

export class XSite implements FixtureSite {
  name = "x";
  variant: SiteVariant = "v1";
  receipts: Receipt[] = [];
  posts: Post[] = [{ id: "500", handle: "someone", text: "Seed thread post about fixtures" }];
  /** Off by default, so the tests measure the script's own duplicate protection, not the server's. */
  rejectDuplicates = false;
  private seq = 1000;

  private article(p: Post): string {
    const t = T[this.variant === "minor" ? "minor" : "v1"];
    return `<article role="article" class="post" data-testid="${t.tweet}"><div class="post-head"><a href="/${p.handle}">@${p.handle}</a> <a class="time" href="/${p.handle}/status/${p.id}">now</a></div>` +
      `<div class="post-text"><p>${esc(p.text)}</p></div></article>`;
  }

  private composer(label: string, button: string): string {
    if (this.variant === "major") {
      return `<div class="cx"><div class="cx-in" contenteditable="true" aria-label="Say something"></div><span class="cx-go" role="button">Share</span></div>`;
    }
    const t = T[this.variant];
    const wrap = (s: string) => (this.variant === "minor" ? `<div class="composer-shell">${s}</div>` : s);
    return `<div class="${t.box}">` + wrap(`<div class="compose-row"><div class="avatar"><img alt="Your avatar"></div><div class="compose-body">` +
      `<div class="editor-frame"><div class="editor" contenteditable="true" role="textbox" aria-multiline="true" aria-label="${label}" data-testid="${t.editor}"></div></div>` +
      `<div class="compose-tools"><div class="tool-icons"><button type="button" aria-label="Add photos" class="icon-btn"></button><button type="button" aria-label="Add emoji" class="icon-btn"></button></div>` +
      `<button type="button" class="${t.btnClass}" data-testid="${t.button}" disabled>${button}</button></div></div></div>`) + `</div>` +
      `<div class="toast-host" role="status" aria-live="polite"></div>`;
  }

  private script(replyTo: string | null): string {
    const t = T[this.variant === "minor" ? "minor" : "v1"];
    if (this.variant === "major") return "";
    return `(() => {
  const ed = document.querySelector('[contenteditable="true"][role="textbox"]');
  const btn = document.querySelector('[data-testid="${t.button}"]');
  const host = document.querySelector('.toast-host');
  ed.addEventListener('input', () => { btn.disabled = ed.innerText.trim() === ''; });
  btn.addEventListener('click', async () => {
    const text = ed.innerText.trim();
    if (!text) return;
    btn.disabled = true;
    const r = await fetch('/i/api/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, replyTo: ${JSON.stringify(replyTo)} }) });
    const data = await r.json();
    const toast = document.createElement('div');
    toast.className = 'toast'; toast.setAttribute('data-testid', '${t.toast}');
    if (r.ok) {
      ed.textContent = '';
      toast.innerHTML = '<span>Your post was sent.</span> <a href="' + data.url + '">View</a>';
    } else {
      toast.innerHTML = '<span>' + data.error + '</span>';
      btn.disabled = false;
    }
    setTimeout(() => host.appendChild(toast), 80);
  });
})();`;
  }

  /** The signed-in account's own profile link (how a page says who "me" is). */
  private account(): string {
    if (this.variant === "major") return "";
    const t = T[this.variant];
    return `<nav class="acct-nav" aria-label="Account"><a href="/me" data-testid="${t.profile}" aria-label="Profile">Me</a></nav>`;
  }

  homeHtml(): string {
    const mine = this.posts.filter((p) => p.handle === "me" || p.id === "500").slice().reverse();
    const t = T[this.variant === "minor" ? "minor" : "v1"];
    const main = `<main role="main" class="main-col">${this.account()}<h1 class="page-title">Home</h1>${this.composer("Post text", "Post")}` +
      `<section class="${t.tl}" aria-label="Timeline">${mine.map((p) => this.article(p)).join("")}</section></main>`;
    return page("Home", chrome(this.variant, main, "Microblog"), this.script(null));
  }

  statusHtml(p: Post): string {
    const parent = p.replyTo ? this.posts.find((q) => q.id === p.replyTo) : undefined;
    const replies = this.posts.filter((q) => q.replyTo === p.id);
    const t = T[this.variant === "minor" ? "minor" : "v1"];
    const main = `<main role="main" class="main-col">${this.account()}<h1 class="page-title">Post</h1>` +
      (parent ? `<div class="parent">${this.article(parent)}</div>` : "") +
      `<div class="focal">${this.article(p)}</div>${this.composer("Post your reply", "Reply")}` +
      `<section class="${t.tl}" aria-label="Replies">${replies.map((q) => this.article(q)).join("")}</section></main>`;
    return page("Post", chrome(this.variant, main, "Microblog"), this.script(p.id));
  }

  handle(req: IncomingMessage, res: ServerResponse, url: URL, body: string): void {
    if (req.method === "GET" && url.pathname === "/home") return send(res, 200, this.homeHtml());
    const m = /^\/([A-Za-z0-9_]+)\/status\/(\d+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const p = this.posts.find((q) => q.id === m[2] && q.handle === m[1]);
      return p ? send(res, 200, this.statusHtml(p)) : send(res, 404, page("Not found", "<p>This post does not exist.</p>"));
    }
    if (req.method === "POST" && url.pathname === "/i/api/create") {
      const { text, replyTo } = JSON.parse(body || "{}") as { text?: string; replyTo?: string | null };
      if (!text?.trim()) return json(res, 400, { error: "Empty post." });
      if (this.rejectDuplicates && this.posts.some((p) => p.handle === "me" && p.text === text && (p.replyTo ?? null) === (replyTo ?? null)))
        return json(res, 403, { error: "You already said that." });
      const id = String(++this.seq);
      this.posts.push({ id, handle: "me", text, ...(replyTo ? { replyTo } : {}) });
      this.receipts.push({ id, text, replyTo: replyTo ?? "" });
      return json(res, 200, { id, url: `/me/status/${id}` });
    }
    send(res, 404, page("Not found", "<p>not found</p>"));
  }
}
