/**
 * @hypercrawl/agent — field-map tests (Batch 4, Testing §"field-map").
 *
 * Pure unit coverage of `buildFieldMap` against hand-built `ElementRef[]` snapshots (the exact
 * shape Batch 2's `read_page` produces) — NO browser, NO network. Asserts:
 *   - common fields match by normalized label (case/space/camelCase/punct-insensitive);
 *   - aliases match (email↔e-mail, fullName↔name, website↔portfolio/url, phone↔mobile, …);
 *   - non-text controls (buttons/checkboxes/links) are never auto-filled;
 *   - unmatched profile keys are left out (and a field is never double-filled);
 *   - whole-word anchoring avoids false positives (name ≠ username/company);
 *   - empty profile values are skipped;
 *   - output is deterministic and in DOM order.
 */

import { describe, it, expect } from "vitest";
import { buildFieldMap, normalizeLabel, type CreatorProfile } from "./field-map.js";
import type { ElementRef } from "./types.js";

/** Build a fillable text field ref. */
function field(ref: string, name: string, role = "textbox"): ElementRef {
  return { ref, role, name, selector: `#${ref}`, x: 0, y: 0 };
}

describe("normalizeLabel", () => {
  it("collapses case, punctuation, and camelCase to a single spaced token string", () => {
    expect(normalizeLabel("fullName")).toBe("full name");
    expect(normalizeLabel("Full Name")).toBe("full name");
    expect(normalizeLabel("full-name")).toBe("full name");
    expect(normalizeLabel("FULL_NAME")).toBe("full name");
    expect(normalizeLabel("full   name")).toBe("full name");
    expect(normalizeLabel("E-Mail Address")).toBe("e mail address");
  });
});

describe("buildFieldMap — common fields & aliases", () => {
  it("matches identity fields by exact normalized label", () => {
    const snap = [
      field("e1", "Full Name"),
      field("e2", "Email"),
      field("e3", "Phone"),
    ];
    const profile: CreatorProfile = {
      fields: { fullName: "Ada Lovelace", email: "ada@x.com", phone: "555-1212" },
    };
    const fills = buildFieldMap(snap, profile);
    expect(fills).toEqual([
      { selector: "#e1", value: "Ada Lovelace", profileKey: "fullName", fieldName: "Full Name" },
      { selector: "#e2", value: "ada@x.com", profileKey: "email", fieldName: "Email" },
      { selector: "#e3", value: "555-1212", profileKey: "phone", fieldName: "Phone" },
    ]);
  });

  it("matches via aliases (email↔e-mail, website↔portfolio/url, phone↔mobile)", () => {
    const snap = [
      field("e1", "E-Mail Address"),
      field("e2", "Portfolio URL"),
      field("e3", "Mobile"),
    ];
    const profile: CreatorProfile = {
      fields: { email: "ada@x.com", website: "https://ada.dev", phone: "555" },
    };
    const fills = buildFieldMap(snap, profile);
    expect(fills.map((f) => [f.profileKey, f.selector])).toEqual([
      ["email", "#e1"],
      ["website", "#e2"],
      ["phone", "#e3"],
    ]);
  });

  it("matches a label that contains the field name as a whole word (Your Name → name)", () => {
    const snap = [field("e1", "Your Name")];
    const fills = buildFieldMap(snap, { fields: { fullName: "Ada" } });
    expect(fills).toEqual([
      { selector: "#e1", value: "Ada", profileKey: "fullName", fieldName: "Your Name" },
    ]);
  });
});

describe("buildFieldMap — anti-false-positive anchoring", () => {
  it("does NOT match 'name' against 'username' or 'company'", () => {
    const snap = [field("e1", "Username"), field("e2", "Company")];
    const fills = buildFieldMap(snap, { fields: { fullName: "Ada" } });
    expect(fills).toEqual([]);
  });
});

describe("buildFieldMap — cross-concept specificity (no wrong fills)", () => {
  it("does NOT let location's 'address' alias hijack an 'Email Address' field", () => {
    // Pre-fix: location matched "email address" via the bare "address" alias and typed the
    // city into the email field — a wrong fill (worse than leaving it empty).
    const snap = [field("e1", "Email Address")];
    const fills = buildFieldMap(snap, { fields: { location: "Berlin" } });
    expect(fills).toEqual([]);
  });

  it("does NOT let 'name' claim a 'Company Name' field (company denotes it more specifically)", () => {
    // Pre-fix: fullName matched "company name" via the whole-word "name" run.
    const snap = [field("e1", "Company Name")];
    const fills = buildFieldMap(snap, { fields: { fullName: "Ada" } });
    expect(fills).toEqual([]);
  });

  it("still fills a bare 'Address' field from location (no regression)", () => {
    const snap = [field("e1", "Address")];
    const fills = buildFieldMap(snap, { fields: { location: "Berlin" } });
    expect(fills).toEqual([
      { selector: "#e1", value: "Berlin", profileKey: "location", fieldName: "Address" },
    ]);
  });

  it("routes 'Email Address' to email even when location is earlier in the profile", () => {
    // Pre-fix: with location BEFORE email in insertion order, location greedily claimed the
    // email field first. Specificity (email's "email address" > location's "address") fixes it.
    const snap = [field("e1", "Email Address")];
    const fills = buildFieldMap(snap, { fields: { location: "Berlin", email: "ada@x.com" } });
    expect(fills).toEqual([
      { selector: "#e1", value: "ada@x.com", profileKey: "email", fieldName: "Email Address" },
    ]);
  });

  it("fills a 'Company Name' field from the company key", () => {
    const snap = [field("e1", "Company Name")];
    const fills = buildFieldMap(snap, { fields: { company: "Acme Inc" } });
    expect(fills).toEqual([
      { selector: "#e1", value: "Acme Inc", profileKey: "company", fieldName: "Company Name" },
    ]);
  });
});

describe("buildFieldMap — non-fillable controls are never auto-filled", () => {
  it("ignores buttons, checkboxes, radios, links", () => {
    const snap: ElementRef[] = [
      { ref: "e1", role: "button", name: "Email", selector: "#b", x: 0, y: 0 },
      { ref: "e2", role: "checkbox", name: "Email me", selector: "#c", x: 0, y: 0 },
      { ref: "e3", role: "link", name: "Email us", selector: "#l", x: 0, y: 0 },
    ];
    const fills = buildFieldMap(snap, { fields: { email: "ada@x.com" } });
    expect(fills).toEqual([]);
  });

  it("fills a select (combobox) field", () => {
    const snap = [field("e1", "Location", "combobox")];
    const fills = buildFieldMap(snap, { fields: { location: "NYC" } });
    expect(fills).toEqual([
      { selector: "#e1", value: "NYC", profileKey: "location", fieldName: "Location" },
    ]);
  });
});

describe("buildFieldMap — misses, no double-fill, empties, determinism", () => {
  it("leaves unmatched profile keys unfilled", () => {
    const snap = [field("e1", "Email")];
    const fills = buildFieldMap(snap, {
      fields: { email: "ada@x.com", favoriteColor: "blue" },
    });
    expect(fills).toEqual([
      { selector: "#e1", value: "ada@x.com", profileKey: "email", fieldName: "Email" },
    ]);
  });

  it("fills each field at most once and each key at most once", () => {
    // Two fields both matchable by 'website' aliases; only the first is claimed.
    const snap = [field("e1", "Website"), field("e2", "URL")];
    const fills = buildFieldMap(snap, { fields: { website: "https://ada.dev" } });
    expect(fills).toHaveLength(1);
    expect(fills[0]!.selector).toBe("#e1");
  });

  it("skips empty-string values (never types an empty over a field)", () => {
    const snap = [field("e1", "Email"), field("e2", "Phone")];
    const fills = buildFieldMap(snap, { fields: { email: "", phone: "555" } });
    expect(fills).toEqual([
      { selector: "#e2", value: "555", profileKey: "phone", fieldName: "Phone" },
    ]);
  });

  it("skips whitespace-only values (spaces/tabs/newlines are blanks, never typed)", () => {
    // A value that is only whitespace is effectively empty — typing it would write a
    // blank over the field (and CLAIM that field), exactly what the empty-string skip
    // exists to prevent. Only the website key carries real content.
    const snap = [field("e1", "Email"), field("e2", "Phone"), field("e3", "Website")];
    const fills = buildFieldMap(snap, {
      fields: { email: "   ", phone: "\t", website: "https://ada.dev" },
    });
    expect(fills).toEqual([
      { selector: "#e3", value: "https://ada.dev", profileKey: "website", fieldName: "Website" },
    ]);
  });

  it("a whitespace-only value does NOT claim its field (a later real key can still fill it)", () => {
    // Two keys denote the same concept (website ↔ url). A blank `website` must not
    // claim the field and lock out the real `url` value behind it.
    const snap = [field("e1", "Website")];
    const fills = buildFieldMap(snap, { fields: { website: "  ", url: "https://ada.dev" } });
    expect(fills).toEqual([
      { selector: "#e1", value: "https://ada.dev", profileKey: "url", fieldName: "Website" },
    ]);
  });

  it("emits fills in DOM order regardless of profile key order", () => {
    const snap = [field("e1", "Email"), field("e2", "Full Name"), field("e3", "Phone")];
    const profile: CreatorProfile = {
      // Deliberately out of DOM order.
      fields: { phone: "555", fullName: "Ada", email: "ada@x.com" },
    };
    const fills = buildFieldMap(snap, profile);
    expect(fills.map((f) => f.selector)).toEqual(["#e1", "#e2", "#e3"]);
  });

  it("ignores fields without a selector (can't be targeted)", () => {
    const snap: ElementRef[] = [{ ref: "e1", role: "textbox", name: "Email", x: 0, y: 0 }];
    const fills = buildFieldMap(snap, { fields: { email: "ada@x.com" } });
    expect(fills).toEqual([]);
  });
});
