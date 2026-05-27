import { describe, it, expect, afterAll } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchRenderedHtml } from "./browser.js";

const dir = mkdtempSync(join(tmpdir(), "hc-browser-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("fetchRenderedHtml", () => {
  it("returns the rendered HTML of a page (incl. JS-set content)", async () => {
    const file = join(dir, "page.html");
    writeFileSync(
      file,
      `<html><body><div id="x">orig</div><script>document.getElementById('x').textContent='rendered'</script></body></html>`,
    );
    const html = await fetchRenderedHtml(pathToFileURL(file).href);
    expect(html).toContain("rendered");
  }, 30000);
});
