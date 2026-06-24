import * as cheerio from "cheerio";

const NOISE = ["script", "style", "noscript", "iframe", "svg"];
const KEEP_ATTRS = ["id", "class", "role", "aria-label", "slot", "name", "type", "href"];

export function reduceDom(html: string, maxChars = 12000): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
  const lines: string[] = [];
  let used = 0;
  $("body *").each((_, el) => {
    if (used >= maxChars) return false;
    const tag = (el as { tagName?: string }).tagName;
    if (!tag) return;
    const $el = $(el);
    const attrs: string[] = [];
    const raw = ($el.attr() ?? {}) as Record<string, string>;
    for (const a of KEEP_ATTRS) if (raw[a]) attrs.push(`${a}="${raw[a].slice(0, 80)}"`);
    for (const k of Object.keys(raw)) if (k.startsWith("data-")) attrs.push(`${k}="${(raw[k] ?? "").slice(0, 80)}"`);
    const text = $el.clone().children().remove().end().text().trim().replace(/\s+/g, " ").slice(0, 80);
    const line = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>${text}`;
    // Skip an over-budget element and keep scanning — returning false here
    // would BREAK the whole iteration, silently dropping every later element
    // (incl. small ones that still fit) just because this one was too big.
    if (used + line.length + 1 > maxChars) return;
    lines.push(line);
    used += line.length + 1;
    return;
  });
  return lines.join("\n");
}
