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
export const ACTIONABLE_AT = (el: any, at: [number, number]): string | null => {
  const fx = at[0];
  const fy = at[1];
  if (!el || !el.isConnected) return "detached from the page";
  const formControl = typeof el.matches === "function" && el.matches("button, input, select, textarea, option, optgroup, fieldset");
  if (el.disabled === true || (formControl && typeof el.matches === "function" && el.matches(":disabled"))) {
    return "disabled";
  }
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return "not visible (empty box)";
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
