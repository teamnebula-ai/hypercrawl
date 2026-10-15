/**
 * The injected "Scrape this page" extractor, run in a real headless Chromium
 * against small hand-written pages (fake names), the way Chrome runs it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { extractPageRows } from "./page-extract.js";

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  // Serve each test's fixture at a real https URL, so links resolve as on a live site.
  await page.route("https://example.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: pageHtml, headers: { "cache-control": "no-store" } }));
}, 60_000);
afterAll(async () => { await browser?.close(); });

let pageHtml = "";
async function extract(html: string, url = "https://example.test/list?q=founders#top") {
  pageHtml = html;
  await page.goto("about:blank");
  await page.goto(url);
  return page.evaluate(extractPageRows);
}

describe("extractPageRows", () => {
  it("reads a table with header keys and canonical cell links", async () => {
    const result = await extract(`<title>Directory</title><table>
      <thead><tr><th>Full name</th><th>Company</th><th>City</th></tr></thead>
      <tbody>
        <tr><td><a href="/p/ada?utm_source=x&token=s3cret">Ada Example</a></td><td>Acme Co</td><td>Austin</td></tr>
        <tr><td><a href="https://example.test/p/bo#about">Bo Sample</a></td><td>Beta LLC</td><td>Boston</td></tr>
      </tbody></table>`);
    expect(result).toEqual({
      url: "https://example.test/list?q=founders", title: "Directory", kind: "table",
      rows: [
        { full_name: "Ada Example", full_name_url: "https://example.test/p/ada", company: "Acme Co", city: "Austin" },
        { full_name: "Bo Sample", full_name_url: "https://example.test/p/bo", company: "Beta LLC", city: "Boston" },
      ],
    });
  });

  it("picks the repeated result cards over the navigation menu", async () => {
    const card = (name: string, slug: string) => `<li class="result"><h3><a href="/in/${slug}/?trk=abc">${name}</a></h3>
      <div class="sub">Founder at Example Labs</div><span>Denver, CO</span></li>`;
    const result = await extract(`<title>Search</title>
      <nav><ul><li><a href="/home">Home</a></li><li><a href="/jobs">Jobs</a></li><li><a href="/a">A</a></li><li><a href="/b">B</a></li><li><a href="/c">C</a></li></ul></nav>
      <ul class="results">${card("Ada Example", "ada")}${card("Bo Sample", "bo")}${card("Cy Placeholder", "cy")}</ul>`);
    expect(result.kind).toBe("cards");
    expect(result.rows).toEqual([
      { title: "Ada Example", url: "https://example.test/in/ada/", text_1: "Ada Example", text_2: "Founder at Example Labs", text_3: "Denver, CO" },
      { title: "Bo Sample", url: "https://example.test/in/bo/", text_1: "Bo Sample", text_2: "Founder at Example Labs", text_3: "Denver, CO" },
      { title: "Cy Placeholder", url: "https://example.test/in/cy/", text_1: "Cy Placeholder", text_2: "Founder at Example Labs", text_3: "Denver, CO" },
    ]);
  });

  it("never returns form values, hidden content, scripts or markup", async () => {
    const card = (n: number) => `<div class="c"><a href="/x/${n}">Person ${n}</a>
      <input type="hidden" value="secret-hidden-input"><input value="secret-typed"><textarea>secret-draft</textarea>
      <select><option>secret-option</option></select><span style="display:none">secret-display-none</span>
      <span hidden>secret-hidden-attr</span><span aria-hidden="true">secret-aria</span>
      <script>var t = "secret-script"</script><b>Visible ${n}</b></div>`;
    const result = await extract(`<title>T</title><main>${card(1)}${card(2)}${card(3)}</main>`);
    const flat = JSON.stringify(result);
    expect(flat).not.toMatch(/secret|<b>|<span/);
    expect(result.rows[0]).toEqual({ title: "Person 1", url: "https://example.test/x/1", text_1: "Person 1", text_2: "Visible 1" });
  });

  it("returns no rows on a page without a list", async () => {
    expect((await extract("<title>Hi</title><p>Just one paragraph of prose.</p>")).rows).toEqual([]);
  });
});
