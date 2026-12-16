/** Find JSON objects inside a model reply that has prose around them. */

/**
 * Every top-level balanced `{...}` span in `text`, in order. Braces inside JSON
 * strings (with escapes) do not count, so a value like "a {b}" stays intact.
 */
export function jsonObjectSpans(text: string): string[] {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) spans.push(text.slice(start, i + 1));
    }
  }
  return spans;
}

/**
 * The one embedded object `read` accepts, for a reply that is not pure JSON. Two
 * usable objects return null: picking one could click the wrong thing.
 */
export function soleEmbeddedObject<T>(raw: string, read: (value: unknown) => T | null): T | null {
  const found: T[] = [];
  for (const span of jsonObjectSpans(raw)) {
    let value: unknown;
    try {
      value = JSON.parse(span);
    } catch {
      continue;
    }
    const reply = read(value);
    if (reply !== null) found.push(reply);
  }
  return found.length === 1 ? found[0]! : null;
}
