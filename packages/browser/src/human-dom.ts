/**
 * In-page element helpers shared by the Playwright and Puppeteer adapters for the human
 * pacer. Each is passed to the backend's element `evaluate`, so it runs in the page
 * with the element as its first argument. This package has no DOM lib types, hence
 * `any` for browser objects. Kept free of named inner functions so serialisation is safe.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Would a press at `at` = [fx, fy], as fractions of the element's box, reach the element?
 * null when it would; otherwise the reason. The hit test runs in the element's own
 * document (frames) and root (shadow DOM). A <label> for the element counts as a hit.
 */
/**
 * The box a press aims at, relative to the element's bounding box: null when that is the
 * bounding box itself, else the widest of its line boxes. An inline element that wraps onto
 * several lines has a bounding box spanning them all, whose centre can fall between them.
 * ACTIONABLE_AT and the pacer's press box (via the handle's boundingBox) use the same choice.
 */
export const PRESS_RECT = (el: any): { dx: number; dy: number; width: number; height: number } | null => {
  if (!el || typeof el.getClientRects !== "function") return null;
  const rects = Array.from(el.getClientRects() as ArrayLike<{ left: number; top: number; width: number; height: number }>)
    .filter((r) => r.width > 0 && r.height > 0);
  if (rects.length < 2) return null;
  const u = el.getBoundingClientRect();
  const best = rects.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  return { dx: best.left - u.left, dy: best.top - u.top, width: best.width, height: best.height };
};

export const ACTIONABLE_AT = (el: any, at: [number, number]): string | null => {
  const fx = at[0];
  const fy = at[1];
  if (!el || !el.isConnected) return "detached from the page";
  const formControl = typeof el.matches === "function" && el.matches("button, input, select, textarea, option, optgroup, fieldset");
  if (el.disabled === true || (formControl && typeof el.matches === "function" && el.matches(":disabled"))) {
    return "disabled";
  }
  let r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return "not visible (empty box)";
  // A wrapped inline element: aim at its widest line box (the same choice as PRESS_RECT,
  // inlined because this function is serialised into the page on its own).
  if (typeof el.getClientRects === "function") {
    const rects = Array.from(el.getClientRects() as ArrayLike<{ left: number; top: number; width: number; height: number }>)
      .filter((q) => q.width > 0 && q.height > 0);
    if (rects.length > 1) r = rects.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  }
  const x = r.left + fx * r.width;
  const y = r.top + fy * r.height;
  const root = el.getRootNode ? el.getRootNode() : null;
  const scope = root && typeof root.elementFromPoint === "function" ? root : el.ownerDocument;
  const hit = scope.elementFromPoint(x, y);
  if (!hit) return "outside the viewport";
  if (hit === el || el.contains(hit)) return null;
  const label = typeof hit.closest === "function" ? hit.closest("label") : null;
  if (label && label.control === el) return null;
  let d = String(hit.tagName || "element").toLowerCase();
  if (hit.id) d += "#" + hit.id;
  else if (typeof hit.className === "string" && hit.className.trim()) {
    d += "." + hit.className.trim().split(/\s+/).slice(0, 2).join(".");
  }
  return "covered by " + d;
};

/** Put the caret at the end of an input/textarea value or a contenteditable. */
export const CARET_TO_END = (el: any): boolean => {
  const tag = String(el.tagName || "").toUpperCase();
  if ((tag === "INPUT" || tag === "TEXTAREA") && typeof el.value === "string") {
    try {
      const n = el.value.length;
      el.setSelectionRange(n, n);
      return true;
    } catch {
      // email/number inputs do not support selection ranges.
      return false;
    }
  }
  if (el.isContentEditable) {
    const doc = el.ownerDocument;
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = doc.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }
  return false;
};

/** Select an element's whole editable content, so the next key press replaces it. */
export const SELECT_ALL_IN = (el: any): boolean => {
  const tag = String(el.tagName || "").toUpperCase();
  if ((tag === "INPUT" || tag === "TEXTAREA") && typeof el.select === "function") {
    el.select();
    return true;
  }
  if (el.isContentEditable) {
    const doc = el.ownerDocument;
    const range = doc.createRange();
    range.selectNodeContents(el);
    const sel = doc.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }
  return false;
};

/** C0 controls and DEL: typed as keys these become Enter, Tab and the like. */
export const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/**
 * The state a ref step checks before pressing (HYPERCRAWL_SNAPSHOT): whether the element
 * is hidden or disabled (a reason, else null), its form context (is it a form's submit
 * control; the form's own submit control and its name; is it editable), and, with
 * `scroll`, brings it to the centre of its scroll containers first. Covered/unreachable is
 * checked separately with ACTIONABLE_AT after the scroll.
 */
export const TARGET_STATE = (el: any, scroll: boolean): {
  reason: string | null;
  submitControl: boolean;
  inForm: boolean;
  formSubmitName: string | null;
  readOnlyForm: boolean;
  editable: boolean;
  multiline: boolean;
} => {
  const out = { reason: null as string | null, submitControl: false, inForm: false, formSubmitName: null as string | null, readOnlyForm: false, editable: false, multiline: false };
  if (!el || !el.isConnected) {
    out.reason = "detached from the page";
    return out;
  }
  const view = el.ownerDocument.defaultView;
  let hidden = false;
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    const st = view.getComputedStyle(n);
    if (st.display === "none" || n.hidden === true) hidden = true;
    if (n === el && (st.visibility === "hidden" || st.visibility === "collapse")) hidden = true;
    if (hidden) break;
  }
  const r0 = el.getBoundingClientRect();
  if (hidden || !(r0.width > 0 && r0.height > 0)) out.reason = "hidden";
  else if (el.disabled === true || (typeof el.matches === "function" && el.matches(":disabled")) ||
    (typeof el.closest === "function" && el.closest("[aria-disabled=true]"))) out.reason = "disabled";
  const tag = String(el.tagName || "").toUpperCase();
  const type = String(el.getAttribute("type") || "").toLowerCase();
  const form = el.form || (typeof el.closest === "function" ? el.closest("form") : null);
  out.inForm = !!form;
  out.submitControl = !!form && ((tag === "BUTTON" && (type === "" || type === "submit")) || (tag === "INPUT" && (type === "submit" || type === "image")));
  if (form) {
    // A search form (role=search, or a declared method=get) reads a page; it commits nothing.
    out.readOnlyForm = String(form.getAttribute("role") || "").toLowerCase() === "search" ||
      String(form.getAttribute("method") || "").trim().toLowerCase() === "get";
    const s = form.querySelector("button:not([type]), button[type=submit], input[type=submit], input[type=image]");
    if (s) {
      const label = s.getAttribute("aria-label") || (s.tagName === "INPUT" ? s.value || s.getAttribute("alt") : s.textContent) || "";
      out.formSubmitName = String(label).replace(/\s+/g, " ").trim();
    }
  }
  out.multiline = tag === "TEXTAREA" || el.isContentEditable === true;
  out.editable = out.multiline || (tag === "INPUT" && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden", "range", "color"].includes(type)) || tag === "SELECT";
  if (scroll && !out.reason && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center" });
  return out;
};
