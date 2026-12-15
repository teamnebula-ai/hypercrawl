/**
 * A hand-written "post a message" script used by the unit and integration tests.
 * The site it targets is a local fixture (see fake-site.ts and the loopback server
 * in chromium.integration.test.ts); nothing here names a real site or account.
 */
import { structureFingerprint } from "@hypercrawl/core";
import type { ScriptInput } from "../schema.js";
import { composeHtml } from "./fake-site.js";

/** CSS selectors the compose page's steps depend on (their F4 dependency regions are stored). */
export const COMPOSE_DEPS = ["#message", "#submit"];

export function postScript(over: { host?: string; base?: string; authoredHtml?: string } = {}): ScriptInput {
  const base = over.base ?? "http://board.test";
  const authored = over.authoredHtml ?? composeHtml("v1");
  return {
    schemaVersion: 1,
    id: "board.test:post:/compose",
    version: 1,
    site: { host: over.host ?? "board.test", pathPattern: "^/compose" },
    intent: "post",
    description: "Post a message to the fixture board.",
    inputs: {
      text: { type: "string", required: true, maxLength: 280 },
    },
    pages: [
      {
        id: "compose",
        urlPattern: "/compose$",
        fingerprint: structureFingerprint(authored, { selectors: COMPOSE_DEPS }),
        dependsOn: COMPOSE_DEPS,
      },
    ],
    steps: [
      { id: "open", kind: "navigate", url: `${base}/compose`, expectPage: "compose" },
      {
        id: "dup",
        kind: "duplicate_check",
        target: [{ by: "css", selector: "article.post" }],
        containsText: "{{inputs.text}}",
      },
      {
        id: "body",
        kind: "type",
        target: [
          { by: "label", label: "Message" },
          { by: "css", selector: "#message" },
        ],
        text: "{{inputs.text}}",
      },
      {
        id: "submit",
        kind: "click",
        irreversible: true,
        target: [
          { by: "role", role: "button", name: "Post", exact: true },
          { by: "text", text: "Publish", exact: true },
          { by: "css", selector: "#submit" },
        ],
        timeoutMs: 2000,
      },
      { id: "landed", kind: "wait_for", urlPattern: "/post/\\d+$", timeoutMs: 3000 },
      { id: "url", kind: "capture_url", as: "postUrl" },
    ],
    postconditions: [
      { kind: "url_matches", pattern: "/post/(?<postId>\\d+)$" },
      { kind: "element_present", target: [{ by: "css", selector: "article.post" }], containsText: "{{inputs.text}}" },
    ],
    idempotency: { key: "{{inputs.text}}" },
    result: { url: "{{captured.postUrl}}" },
  };
}
