/**
 * Generic form fill (action-surface.md 3.7). `formFillEntry` turns a form spec
 * (fields by label, with an optional CSS id hook) into a script: fill every
 * field, tick the checkboxes, submit once (irreversible), then prove success by
 * the success URL and a success marker. A form that rejects the input (client or
 * server validation) never reaches the success URL, so the run fails with the
 * page's own error, and nothing is reported as sent.
 */
import type { InputSpec, Locator, Step } from "../schema.js";
import { entryPages, trimBase, type LibraryEntry } from "./types.js";

export interface FormField {
  /** Input name the caller supplies (omit for a checkbox the script always ticks). */
  input?: string;
  label: string;
  kind: "text" | "select" | "checkbox";
  /** Primary CSS hook, e.g. "#email". The label is the fallback. */
  css?: string;
  spec?: Partial<InputSpec>;
}

export interface FormSpec {
  id: string;
  description: string;
  /** Path of the form under the base, e.g. /contact. */
  path: string;
  fields: FormField[];
  submit: { label: string; css?: string };
  /** Regex of the URL the form lands on after a successful submit; named groups are captured. */
  successUrl: string;
  /** A visible success marker, e.g. the "Thank you" heading. */
  successMarker: Locator[];
  /** Inputs that identify one submission (the idempotency key). */
  keyInputs: string[];
  live?: LibraryEntry["live"];
}

export function formFillEntry(spec: FormSpec): LibraryEntry {
  const pathRe = spec.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
  const dependsOn = [...spec.fields.map((f) => f.css), spec.submit.css].filter((s): s is string => !!s);
  const entry: LibraryEntry = {
    id: spec.id,
    intent: "form_fill",
    description: spec.description,
    ...(spec.live ? { live: spec.live } : {}),
    pages: [{ id: "form", urlPattern: pathRe, dependsOn }],
    pageUrl: (_id, base) => `${trimBase(base)}${spec.path}`,
    build: ({ base, host, hostAliases, fingerprints }) => {
      const target = (f: { css?: string; label: string }, role?: string): Locator[] => [
        ...(f.css ? [{ by: "css" as const, selector: f.css }] : []),
        { by: "label", label: f.label, exact: true },
        ...(role ? [{ by: "role" as const, role, name: f.label, exact: true }] : []),
      ];
      const steps: Step[] | unknown[] = [
        { id: "open", kind: "navigate", url: `${trimBase(base)}${spec.path}`, expectPage: "form", timeoutMs: 15000 },
        ...spec.fields.map((f, i) => {
          const id = `f${i}_${(f.input ?? f.kind).replace(/[^A-Za-z0-9_-]/g, "_")}`;
          if (f.kind === "checkbox") return { id, kind: "click", target: target(f, "checkbox") };
          if (f.kind === "select") return { id, kind: "select", target: target(f, "combobox"), value: `{{inputs.${f.input}}}` };
          return { id, kind: "type", target: target(f, "textbox"), text: `{{inputs.${f.input}}}` };
        }),
        { id: "submit", kind: "click", irreversible: true, target: target(spec.submit, "button").filter((l) => l.by !== "label") },
        { id: "landed", kind: "wait_for", urlPattern: spec.successUrl, timeoutMs: 10000 },
        { id: "url", kind: "capture_url", as: "resultUrl" },
      ];
      const inputs: Record<string, InputSpec> = {};
      for (const f of spec.fields) if (f.input) inputs[f.input] = { type: "string", required: true, ...f.spec } as InputSpec;
      return {
        schemaVersion: 1,
        id: spec.id,
        version: 1,
        site: { host, hostAliases: hostAliases ?? [] },
        intent: "form_fill",
        description: spec.description,
        inputs,
        pages: entryPages(spec.id, entry.pages, fingerprints),
        steps: steps as Step[],
        postconditions: [
          { kind: "url_matches", pattern: spec.successUrl },
          { kind: "element_present", target: spec.successMarker },
        ],
        idempotency: { key: spec.keyInputs.map((k) => `{{inputs.${k}}}`).join("|") },
        result: { url: "{{captured.resultUrl}}" },
      };
    },
  };
  return entry;
}

/** The generic contact-form script (name, email, topic, message, consent). */
export const contactForm: LibraryEntry = formFillEntry({
  id: "form.contact",
  description: "Fill and send a contact form (name, email, topic, message, consent); returns the confirmation page URL.",
  path: "/contact",
  fields: [
    { input: "name", label: "Full name", kind: "text", css: "#name", spec: { maxLength: 200 } },
    { input: "email", label: "Email", kind: "text", css: "#email", spec: { maxLength: 320 } },
    { input: "topic", label: "Topic", kind: "select", css: "#topic" },
    { input: "message", label: "Message", kind: "text", css: "#message", spec: { maxLength: 5000 } },
    { label: "I agree to be contacted", kind: "checkbox", css: "#consent" },
  ],
  submit: { label: "Send message", css: "#send" },
  successUrl: "/contact/thanks/(?<reference>REF-\\d+)$",
  successMarker: [{ by: "role", role: "heading", name: "Thank you", exact: true }, { by: "text", text: "Thank you" }],
  keyInputs: ["email", "message"],
});
