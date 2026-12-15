/**
 * A professional-network feed shape: "Start a post" opens a dialog with a rich
 * text editor and a Post button; after posting a toast offers "View post", which
 * leads to the activity permalink. Hand-written fixture, loopback only.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { chrome, esc, json, page, send, type FixtureSite, type Receipt, type SiteVariant } from "./server.js";

const C = {
  v1: { trigger: "share-box-feed-entry__trigger", box: "share-box", editor: "ql-editor", submit: "share-actions__primary-action", toast: "artdeco-toast-item", update: "feed-shared-update-v2", identity: "feed-identity-module" },
  minor: { trigger: "sharebox-open", box: "sharebox-v2", editor: "rte-body", submit: "sharebox-submit", toast: "notice-item", update: "feed-item-v3", identity: "me-card" },
} as const;

export class LinkedInSite implements FixtureSite {
  name = "linkedin";
  variant: SiteVariant = "v1";
  receipts: Receipt[] = [];
  /** The seed post is someone else's; posts made through the fixture are the signed-in member's ("me"). */
  posts: Array<{ id: string; text: string; author: string }> = [{ id: "7000", text: "Welcome to the fixture feed", author: "someone" }];
  private seq = 7100;

  private update(p: { id: string; text: string; author: string }): string {
    const c = C[this.variant === "minor" ? "minor" : "v1"];
    return `<article role="article" class="${c.update}" data-urn="urn:li:activity:${p.id}"><div class="actor"><a href="/in/${p.author}/">${p.author === "me" ? "Me" : "Someone"}</a></div>` +
      `<div class="commentary"><span>${esc(p.text)}</span></div><a class="perma" href="/feed/update/urn:li:activity:${p.id}/">Open</a></article>`;
  }

  feedHtml(): string {
    if (this.variant === "major") {
      return page("Feed", chrome("major", `<div class="pf"><div class="pf-in" contenteditable="true" aria-label="Write here"></div><span class="pf-go" role="button">Publish</span></div>`, "Network"));
    }
    const c = C[this.variant];
    const main = `<main role="main" class="scaffold-main"><div class="${c.identity}"><a href="/in/me/" aria-label="View my profile">Me</a></div><div class="${c.box}"><div class="${c.box}__row"><img alt="Your photo">` +
      `<button type="button" class="${c.trigger}">Start a post</button></div><div class="${c.box}__extras"><button type="button">Media</button><button type="button">Event</button><button type="button">Write article</button></div></div>` +
      `<div role="dialog" aria-label="Create a post" class="${c.box}__dialog" hidden><div class="dialog-head"><h2>Create a post</h2><button type="button" aria-label="Dismiss">x</button></div>` +
      `<div class="editor-container"><div class="${c.editor}" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Text editor for creating content"></div></div>` +
      `<div class="share-actions"><button type="button" class="${c.submit}" disabled>Post</button></div></div>` +
      `<div class="toasts" role="status" aria-live="polite"></div>` +
      `<section class="feed" aria-label="Feed">${this.posts.slice().reverse().map((p) => this.update(p)).join("")}</section></main>`;
    const js = `(() => {
  const dlg = document.querySelector('[role="dialog"]');
  document.querySelector('.${c.trigger}').addEventListener('click', () => { setTimeout(() => { dlg.hidden = false; }, 60); });
  const ed = dlg.querySelector('[contenteditable="true"]');
  const btn = dlg.querySelector('.${c.submit}');
  ed.addEventListener('input', () => { btn.disabled = ed.innerText.trim() === ''; });
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const r = await fetch('/voyager/api/contentcreation/shares', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commentary: ed.innerText.trim() }) });
    const d = await r.json();
    dlg.hidden = true; ed.textContent = '';
    const t = document.createElement('div'); t.className = '${c.toast}';
    t.innerHTML = r.ok ? '<p>Post successful.</p> <a href="/feed/update/' + d.urn + '/">View post</a>' : '<p>' + d.error + '</p>';
    setTimeout(() => document.querySelector('.toasts').appendChild(t), 120);
  });
})();`;
    return page("Feed", chrome(this.variant, main, "Network"), js);
  }

  handle(req: IncomingMessage, res: ServerResponse, url: URL, body: string): void {
    if (req.method === "GET" && (url.pathname === "/feed/" || url.pathname === "/feed")) return send(res, 200, this.feedHtml());
    const m = /^\/feed\/update\/urn:li:activity:(\d+)\/?$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const p = this.posts.find((q) => q.id === m[1]);
      if (!p) return send(res, 404, page("Not found", "<p>This post cannot be displayed.</p>"));
      return send(res, 200, page("Post", chrome(this.variant === "major" ? "v1" : this.variant, `<main role="main">${this.update(p)}</main>`, "Network")));
    }
    if (req.method === "POST" && url.pathname === "/voyager/api/contentcreation/shares") {
      const { commentary } = JSON.parse(body || "{}") as { commentary?: string };
      if (!commentary) return json(res, 400, { error: "Something went wrong." });
      const id = String(++this.seq);
      this.posts.push({ id, text: commentary, author: "me" });
      this.receipts.push({ id, text: commentary });
      return json(res, 201, { urn: `urn:li:activity:${id}` });
    }
    send(res, 404, page("Not found", "<p>not found</p>"));
  }
}
