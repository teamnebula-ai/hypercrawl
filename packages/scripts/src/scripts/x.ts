/**
 * X post and X reply. Flow (action-surface.md 3.2, 3.3): the home composer or a
 * status page's inline reply box, a contenteditable textbox, the inline Post /
 * Reply button, then the "sent" toast's View link to the new status permalink.
 * Live selectors are PUBLIC-KNOWLEDGE / UNVERIFIED.
 */
import type { Locator } from "../schema.js";
import { entryPages, trimBase, type LibraryEntry } from "./types.js";

const EDITOR = '[data-testid="tweetTextarea_0"]';
const BUTTON = '[data-testid="tweetButtonInline"]';
const TWEET = 'article[data-testid="tweet"]';
const TOAST_LINK = '[data-testid="toast"] a';
/** The signed-in account's profile link: its href is the account's own path, e.g. /handle. */
const PROFILE = 'a[data-testid="AppTabBar_Profile_Link"]';

/** Read who "me" is from the page (primary test id; the Profile link as the fallback). */
const whoAmI = { id: "me", kind: "extract" as const, target: [{ by: "css" as const, selector: PROFILE }, { by: "role" as const, role: "link", name: "Profile", exact: true }], attribute: "href", as: "me" };

/** Only the account's own posts count as an earlier copy, and only with exactly this text. */
const ownPost = (exclude = ""): Locator[] => [
  { by: "css", selector: `${TWEET}:has(a[href="{{captured.me}}"])${exclude}` },
  { by: "css", selector: `[role="article"]:has(a[href="{{captured.me}}"])${exclude}` },
];

const article = (text: string): Locator[] => [
  { by: "css", selector: TWEET },
  { by: "role", role: "article", name: text },
];
const STATUS = "/status/(?<postId>\\d+)$";

export const xPost: LibraryEntry = {
  id: "x.post",
  intent: "post",
  description: "Post text from the home composer; returns the new status permalink.",
  live: { host: "x.com", base: "https://x.com", hostAliases: ["twitter.com"] },
  pages: [{ id: "home", urlPattern: "/home$", dependsOn: [EDITOR, BUTTON, PROFILE] }],
  pageUrl: (_id, base) => `${trimBase(base)}/home`,
  build: ({ base, host, hostAliases, fingerprints }) => ({
    schemaVersion: 1,
    id: "x.post",
    version: 1,
    site: { host, hostAliases: hostAliases ?? [] },
    intent: "post",
    description: xPost.description,
    inputs: { text: { type: "string", required: true, maxLength: 280 } },
    pages: entryPages("x.post", xPost.pages, fingerprints),
    steps: [
      { id: "open", kind: "navigate", url: `${trimBase(base)}/home`, expectPage: "home", timeoutMs: 15000 },
      whoAmI,
      { id: "dup", kind: "duplicate_check", target: ownPost(), containsText: "{{inputs.text}}", exact: true },
      {
        id: "body",
        kind: "type",
        target: [{ by: "css", selector: EDITOR }, { by: "role", role: "textbox", name: "Post text" }, { by: "label", label: "Post text" }],
        text: "{{inputs.text}}",
      },
      {
        id: "post",
        kind: "click",
        irreversible: true,
        target: [{ by: "css", selector: BUTTON }, { by: "role", role: "button", name: "Post", exact: true }],
      },
      { id: "sent", kind: "wait_for", target: [{ by: "css", selector: TOAST_LINK }, { by: "role", role: "link", name: "View", exact: true }], timeoutMs: 10000 },
      { id: "view", kind: "click", target: [{ by: "css", selector: TOAST_LINK }, { by: "role", role: "link", name: "View", exact: true }] },
      { id: "landed", kind: "wait_for", urlPattern: "/status/\\d+$", timeoutMs: 10000 },
      { id: "url", kind: "capture_url", as: "postUrl" },
    ],
    postconditions: [
      { kind: "url_matches", pattern: STATUS },
      { kind: "element_present", target: article("{{inputs.text}}"), containsText: "{{inputs.text}}" },
    ],
    idempotency: { key: "{{inputs.text}}" },
    result: { url: "{{captured.postUrl}}" },
  }),
};

export const xReply: LibraryEntry = {
  id: "x.reply",
  intent: "reply",
  description: "Reply to a status from its page's inline reply box; returns the reply's permalink, verified to answer the parent.",
  live: { host: "x.com", base: "https://x.com", hostAliases: ["twitter.com"] },
  pages: [{ id: "thread", urlPattern: "/status/\\d+$", dependsOn: [EDITOR, BUTTON, PROFILE] }],
  pageUrl: (_id, _base, inputs) => String(inputs.statusUrl),
  build: ({ host, hostAliases, fingerprints }) => ({
    schemaVersion: 1,
    id: "x.reply",
    version: 1,
    site: { host, hostAliases: hostAliases ?? [] },
    intent: "reply",
    description: xReply.description,
    inputs: { statusUrl: { type: "url", required: true }, text: { type: "string", required: true, maxLength: 280 } },
    pages: entryPages("x.reply", xReply.pages, fingerprints),
    steps: [
      { id: "open", kind: "navigate", url: "{{inputs.statusUrl}}", expectPage: "thread", timeoutMs: 15000 },
      { id: "parent", kind: "capture_url", as: "threadUrl", pattern: "/status/(?<parentId>\\d+)$" },
      { id: "focal", kind: "assert", target: [{ by: "css", selector: TWEET }, { by: "role", role: "article", name: "@" }] },
      whoAmI,
      // A reply of mine on this thread, never the status being answered (which links to its own permalink).
      { id: "dup", kind: "duplicate_check", target: ownPost(':not(:has(a[href$="/status/{{captured.parentId}}"]))'), containsText: "{{inputs.text}}", exact: true },
      {
        id: "body",
        kind: "type",
        target: [{ by: "css", selector: EDITOR }, { by: "role", role: "textbox", name: "Post your reply" }, { by: "label", label: "Post your reply" }],
        text: "{{inputs.text}}",
      },
      {
        id: "reply",
        kind: "click",
        irreversible: true,
        target: [{ by: "css", selector: BUTTON }, { by: "role", role: "button", name: "Reply", exact: true }],
      },
      { id: "sent", kind: "wait_for", target: [{ by: "css", selector: TOAST_LINK }, { by: "role", role: "link", name: "View", exact: true }], timeoutMs: 10000 },
      { id: "view", kind: "click", target: [{ by: "css", selector: TOAST_LINK }, { by: "role", role: "link", name: "View", exact: true }] },
      { id: "landed", kind: "wait_for", urlPattern: "/status/\\d+$", timeoutMs: 10000 },
      { id: "url", kind: "capture_url", as: "replyUrl" },
    ],
    postconditions: [
      { kind: "url_matches", pattern: "/status/(?<replyId>\\d+)$" },
      { kind: "element_present", target: article("{{inputs.text}}"), containsText: "{{inputs.text}}" },
      // The reply's page links back to the parent status: it answers THAT post.
      { kind: "element_present", target: [{ by: "css", selector: 'a[href$="/status/{{captured.parentId}}"]' }] },
    ],
    idempotency: { key: "{{inputs.statusUrl}}|{{inputs.text}}" },
    result: { url: "{{captured.replyUrl}}" },
  }),
};
