/**
 * Reddit comment and Reddit post to an owned community (action-surface.md 3.5,
 * 3.6), on the classic form shapes (form.usertext / the submit form), which post
 * with a redirect to the new permalink. A captcha or "not allowed" page is a
 * failed run, never something the script works around. Live selectors are
 * PUBLIC-KNOWLEDGE / UNVERIFIED.
 */
import { entryPages, trimBase, type LibraryEntry } from "./types.js";

const TRIGGER = "button.comment-trigger";
const COMMENT_BOX = 'form.usertext textarea[name="text"]';
const COMMENT_SUBMIT = 'form.usertext button[type="submit"]';
const COMMENT = ".comment .md";
const THREAD = "/r/[A-Za-z0-9_]+/comments/[a-z0-9]+/[^/]+/$";
/** The signed-in user's link in the header; its href is the user's own page. */
const ME = ".header-right .user a";

export const redditComment: LibraryEntry = {
  id: "reddit.comment",
  intent: "comment",
  description: "Comment on a thread; returns the comment's permalink.",
  live: { host: "old.reddit.com", base: "https://old.reddit.com" },
  pages: [{ id: "thread", urlPattern: THREAD, dependsOn: [TRIGGER, COMMENT_BOX, ME] }],
  pageUrl: (_id, _base, inputs) => String(inputs.threadUrl),
  build: ({ host, hostAliases, fingerprints }) => ({
    schemaVersion: 1,
    id: "reddit.comment",
    version: 1,
    site: { host, hostAliases: hostAliases ?? [] },
    intent: "comment",
    description: redditComment.description,
    inputs: { threadUrl: { type: "url", required: true }, text: { type: "string", required: true, maxLength: 10000 } },
    pages: entryPages("reddit.comment", redditComment.pages, fingerprints),
    steps: [
      { id: "open", kind: "navigate", url: "{{inputs.threadUrl}}", expectPage: "thread", timeoutMs: 15000 },
      { id: "me", kind: "extract", target: [{ by: "css", selector: ME }, { by: "label", label: "Your profile", exact: true }], attribute: "href", as: "me" },
      {
        // Only a comment of mine, with exactly this text, is an earlier copy.
        id: "dup",
        kind: "duplicate_check",
        target: [
          { by: "css", selector: '.comment:has(.tagline a[href="{{captured.me}}"]) .md' },
          { by: "css", selector: '[role="article"]:has(a[href="{{captured.me}}"])' },
        ],
        containsText: "{{inputs.text}}",
        exact: true,
      },
      { id: "expand", kind: "click", target: [{ by: "css", selector: TRIGGER }, { by: "role", role: "button", name: "Join the conversation" }] },
      {
        id: "body",
        kind: "type",
        target: [{ by: "css", selector: COMMENT_BOX }, { by: "label", label: "Comment", exact: true }, { by: "role", role: "textbox", name: "Comment", exact: true }],
        text: "{{inputs.text}}",
      },
      {
        id: "submit",
        kind: "click",
        irreversible: true,
        target: [{ by: "css", selector: COMMENT_SUBMIT }, { by: "role", role: "button", name: "Comment", exact: true }],
      },
      { id: "landed", kind: "wait_for", urlPattern: "/comments/[a-z0-9]+/[^/]+/[a-z0-9]+/$", timeoutMs: 10000 },
      { id: "url", kind: "capture_url", as: "commentUrl" },
    ],
    postconditions: [
      { kind: "url_matches", pattern: "/comments/(?<threadId>[a-z0-9]+)/[^/]+/(?<commentId>[a-z0-9]+)/$" },
      {
        kind: "element_present",
        target: [{ by: "css", selector: COMMENT }, { by: "role", role: "article", name: "{{inputs.text}}" }, { by: "text", text: "{{inputs.text}}" }],
        containsText: "{{inputs.text}}",
      },
    ],
    idempotency: { key: "{{inputs.threadUrl}}|{{inputs.text}}" },
    result: { url: "{{captured.commentUrl}}" },
  }),
};

const TITLE = 'textarea[name="title"]';
const BODY = 'textarea[name="text"]';
const SUBMIT = 'button[name="submit"]';

export const redditPost: LibraryEntry = {
  id: "reddit.post",
  intent: "post",
  description: "Submit a text post to a community the account owns; returns the post's permalink.",
  live: { host: "old.reddit.com", base: "https://old.reddit.com" },
  pages: [{ id: "submit", urlPattern: "/r/[A-Za-z0-9_]+/submit/?$", dependsOn: [TITLE, BODY, SUBMIT] }],
  pageUrl: (_id, base, inputs) => `${trimBase(base)}/r/${String(inputs.subreddit)}/submit`,
  build: ({ base, host, hostAliases, fingerprints }) => ({
    schemaVersion: 1,
    id: "reddit.post",
    version: 1,
    site: { host, hostAliases: hostAliases ?? [] },
    intent: "post",
    description: redditPost.description,
    inputs: {
      subreddit: { type: "string", required: true, maxLength: 21 },
      title: { type: "string", required: true, maxLength: 300 },
      body: { type: "string", required: true, maxLength: 40000 },
    },
    pages: entryPages("reddit.post", redditPost.pages, fingerprints),
    steps: [
      { id: "open", kind: "navigate", url: `${trimBase(base)}/r/{{inputs.subreddit}}/submit`, expectPage: "submit", timeoutMs: 15000 },
      { id: "title", kind: "type", target: [{ by: "css", selector: TITLE }, { by: "label", label: "Title", exact: true }], text: "{{inputs.title}}" },
      { id: "body", kind: "type", target: [{ by: "css", selector: BODY }, { by: "label", label: "Body", exact: true }], text: "{{inputs.body}}" },
      {
        id: "submit",
        kind: "click",
        irreversible: true,
        target: [{ by: "css", selector: SUBMIT }, { by: "role", role: "button", name: "Post", exact: true }],
      },
      { id: "landed", kind: "wait_for", urlPattern: "/r/[A-Za-z0-9_]+/comments/[a-z0-9]+/[^/]+/$", timeoutMs: 10000 },
      { id: "url", kind: "capture_url", as: "postUrl" },
    ],
    postconditions: [
      { kind: "url_matches", pattern: "/r/(?<community>[A-Za-z0-9_]+)/comments/(?<postId>[a-z0-9]+)/[^/]+/$" },
      { kind: "element_present", target: [{ by: "role", role: "heading", name: "{{inputs.title}}", exact: true }, { by: "css", selector: "h1" }], containsText: "{{inputs.title}}" },
    ],
    idempotency: { key: "{{inputs.subreddit}}|{{inputs.title}}" },
    result: { url: "{{captured.postUrl}}" },
  }),
};
