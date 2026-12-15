/**
 * LinkedIn post (action-surface.md 3.4). Built and tested OFFLINE ONLY against a
 * hand-written fixture: LinkedIn acting is blocked product-wide. The runtime
 * refuses an irreversible step on a LinkedIn host unless the run passes
 * allowLinkedInActing, and the act verb passes it only when the owner sets
 * HYPERCRAWL_LINKEDIN_ACT=1. Live selectors are PUBLIC-KNOWLEDGE / UNVERIFIED.
 */
import { entryPages, trimBase, type LibraryEntry } from "./types.js";

const TRIGGER = "button.share-box-feed-entry__trigger";
const EDITOR = '.ql-editor[contenteditable="true"]';
const SUBMIT = "button.share-actions__primary-action";
const TOAST_LINK = ".artdeco-toast-item a";
const UPDATE = "article.feed-shared-update-v2";
/** The member's own profile link in the feed's identity card. */
const ME = '.feed-identity-module a[href*="/in/"]';

export const linkedInPost: LibraryEntry = {
  id: "linkedin.post",
  intent: "post",
  description: "Share a text post from the feed's share box; returns the activity permalink. Blocked on live LinkedIn unless the owner enables it.",
  live: { host: "www.linkedin.com", base: "https://www.linkedin.com" },
  pages: [{ id: "feed", urlPattern: "/feed/?$", dependsOn: [TRIGGER, ME] }],
  pageUrl: (_id, base) => `${trimBase(base)}/feed/`,
  build: ({ base, host, hostAliases, fingerprints }) => ({
    schemaVersion: 1,
    id: "linkedin.post",
    version: 1,
    site: { host, hostAliases: hostAliases ?? [] },
    intent: "post",
    description: linkedInPost.description,
    inputs: { text: { type: "string", required: true, maxLength: 3000 } },
    pages: entryPages("linkedin.post", linkedInPost.pages, fingerprints),
    steps: [
      { id: "open", kind: "navigate", url: `${trimBase(base)}/feed/`, expectPage: "feed", timeoutMs: 15000 },
      { id: "me", kind: "extract", target: [{ by: "css", selector: ME }, { by: "label", label: "View my profile", exact: true }], attribute: "href", as: "me" },
      {
        // Only an update of mine, with exactly this text, is an earlier copy.
        id: "dup",
        kind: "duplicate_check",
        target: [
          { by: "css", selector: `${UPDATE}:has(.actor a[href="{{captured.me}}"])` },
          { by: "css", selector: '[role="article"]:has(a[href="{{captured.me}}"])' },
        ],
        containsText: "{{inputs.text}}",
        exact: true,
      },
      { id: "start", kind: "click", target: [{ by: "css", selector: TRIGGER }, { by: "role", role: "button", name: "Start a post" }] },
      {
        id: "body",
        kind: "type",
        target: [{ by: "css", selector: EDITOR }, { by: "role", role: "textbox", name: "Text editor for creating content" }],
        text: "{{inputs.text}}",
      },
      {
        id: "post",
        kind: "click",
        irreversible: true,
        target: [{ by: "css", selector: SUBMIT }, { by: "role", role: "button", name: "Post", exact: true }],
      },
      { id: "toast", kind: "wait_for", target: [{ by: "css", selector: TOAST_LINK }, { by: "role", role: "link", name: "View post" }], timeoutMs: 10000 },
      { id: "view", kind: "click", target: [{ by: "css", selector: TOAST_LINK }, { by: "role", role: "link", name: "View post" }] },
      { id: "landed", kind: "wait_for", urlPattern: "/feed/update/urn:li:activity:\\d+/?$", timeoutMs: 10000 },
      { id: "url", kind: "capture_url", as: "postUrl" },
    ],
    postconditions: [
      { kind: "url_matches", pattern: "/feed/update/urn:li:activity:(?<activityId>\\d+)/?$" },
      {
        kind: "element_present",
        target: [{ by: "css", selector: UPDATE }, { by: "role", role: "article", name: "{{inputs.text}}" }],
        containsText: "{{inputs.text}}",
      },
    ],
    idempotency: { key: "{{inputs.text}}" },
    result: { url: "{{captured.postUrl}}" },
  }),
};
