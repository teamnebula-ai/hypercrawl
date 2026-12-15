/**
 * A generic contact form: text, email, select, textarea and a consent checkbox,
 * validated in the page (aria-invalid + role=alert messages, no submit while
 * invalid) and again on the server. Success redirects to a thank-you page with a
 * reference. Hand-written fixture, loopback only.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { chrome, esc, page, redirect, send, type FixtureSite, type Receipt, type SiteVariant } from "./server.js";

const IDS = {
  v1: { form: "contact-form", name: "name", email: "email", topic: "topic", message: "message", consent: "consent", submit: "send", cls: "field" },
  minor: { form: "enquiry", name: "full-name", email: "email-address", topic: "subject", message: "body", consent: "opt-in", submit: "submit-enquiry", cls: "form-row" },
} as const;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class FormSite implements FixtureSite {
  name = "form";
  variant: SiteVariant = "v1";
  receipts: Receipt[] = [];
  private seq = 0;

  formHtml(errors: Record<string, string> = {}): string {
    if (this.variant === "major") {
      return page("Contact", chrome("major", `<div class="wiz"><div class="wiz-step"><span>Step 1 of 3</span><div class="wiz-q" contenteditable="true"></div></div><span role="button" class="wiz-next">Next</span></div>`, "Company"));
    }
    const i = IDS[this.variant];
    const err = (k: string) => (errors[k] ? `<p role="alert" class="field-error">${esc(errors[k]!)}</p>` : "");
    const inv = (k: string) => (errors[k] ? ` aria-invalid="true"` : "");
    const main = `<main role="main" class="content"><h1>Contact us</h1><form id="${i.form}" method="post" action="/contact" novalidate>` +
      `<div class="${i.cls}"><label for="${i.name}">Full name</label><input id="${i.name}" name="name" type="text"${inv("name")}>${err("name")}</div>` +
      `<div class="${i.cls}"><label for="${i.email}">Email</label><input id="${i.email}" name="email" type="email"${inv("email")}>${err("email")}</div>` +
      `<div class="${i.cls}"><label for="${i.topic}">Topic</label><select id="${i.topic}" name="topic"><option value="">Choose...</option><option value="sales">Sales</option><option value="support">Support</option><option value="other">Other</option></select>${err("topic")}</div>` +
      `<div class="${i.cls}"><label for="${i.message}">Message</label><textarea id="${i.message}" name="message" rows="5"${inv("message")}></textarea>${err("message")}</div>` +
      `<div class="${i.cls}"><input id="${i.consent}" name="consent" type="checkbox" value="yes"><label for="${i.consent}">I agree to be contacted</label>${err("consent")}</div>` +
      `<div class="actions"><button id="${i.submit}" type="submit">Send message</button></div></form></main>`;
    const js = `(() => {
  const f = document.querySelector('form');
  const re = ${EMAIL.toString()};
  f.addEventListener('submit', (e) => {
    f.querySelectorAll('.field-error').forEach((n) => n.remove());
    f.querySelectorAll('[aria-invalid]').forEach((n) => n.removeAttribute('aria-invalid'));
    const bad = [];
    const need = (name, ok, msg) => { if (!ok) { const el = f.elements[name]; el.setAttribute('aria-invalid', 'true'); const p = document.createElement('p'); p.setAttribute('role', 'alert'); p.className = 'field-error'; p.textContent = msg; el.parentElement.appendChild(p); bad.push(name); } };
    need('name', f.elements.name.value.trim() !== '', 'Enter your name.');
    need('email', re.test(f.elements.email.value.trim()), 'Enter a valid email address.');
    need('topic', f.elements.topic.value !== '', 'Choose a topic.');
    need('message', f.elements.message.value.trim().length >= 10, 'Write at least 10 characters.');
    need('consent', f.elements.consent.checked, 'Consent is required.');
    if (bad.length) e.preventDefault();
  });
})();`;
    return page("Contact", chrome(this.variant, main, "Company"), js);
  }

  handle(req: IncomingMessage, res: ServerResponse, url: URL, body: string): void {
    if (url.pathname === "/contact" && req.method === "GET") return send(res, 200, this.formHtml());
    if (url.pathname === "/contact" && req.method === "POST") {
      const f = new URLSearchParams(body);
      const errors: Record<string, string> = {};
      if (!(f.get("name") ?? "").trim()) errors.name = "Enter your name.";
      if (!EMAIL.test((f.get("email") ?? "").trim())) errors.email = "Enter a valid email address.";
      if (!f.get("topic")) errors.topic = "Choose a topic.";
      if ((f.get("message") ?? "").trim().length < 10) errors.message = "Write at least 10 characters.";
      if (f.get("consent") !== "yes") errors.consent = "Consent is required.";
      if (Object.keys(errors).length) return send(res, 422, this.formHtml(errors));
      const id = `REF-${String(++this.seq).padStart(5, "0")}`;
      this.receipts.push({ id, text: f.get("message") ?? "", email: f.get("email") ?? "", topic: f.get("topic") ?? "" });
      return redirect(res, `/contact/thanks/${id}`);
    }
    const m = /^\/contact\/thanks\/(REF-\d{5})$/.exec(url.pathname);
    if (m && req.method === "GET" && this.receipts.some((r) => r.id === m[1])) {
      return send(res, 200, page("Thanks", chrome(this.variant === "major" ? "v1" : this.variant, `<main role="main"><h1>Thank you</h1><p class="ref">Your reference is <strong>${m[1]}</strong>.</p></main>`, "Company")));
    }
    send(res, 404, page("Not found", "<p>not found</p>"));
  }
}
