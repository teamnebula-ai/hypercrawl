/**
 * LinkedIn list extractor, run in headless Chromium on small hand-written pages
 * that mirror Sales Navigator and LinkedIn search markup. All names are fake and
 * nothing touches the network: requests to linkedin.com are answered locally.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { extractLinkedInRows, isLinkedInListUrl } from "./linkedin-extract.js";

let browser: Browser;
let page: Page;
let html = "";
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html, headers: { "cache-control": "no-store" } }));
}, 60_000);
afterAll(async () => { await browser?.close(); });

async function extract(url: string, body: string, opts = { idleMs: 300, maxMs: 3000, stepMs: 50 }) {
  html = body;
  await page.goto("about:blank");
  await page.goto(url);
  return page.evaluate(extractLinkedInRows, opts);
}

const lead = (n: number) => `<li class="artdeco-list__item"><div data-x-search-result="LEAD">
  <div class="artdeco-entity-lockup__title"><a href="/sales/lead/ACwAA${n},NAME_SEARCH,tok${n}?_ntb=x">
    <span data-anonymize="person-name">Lead Person ${n}</span></a>
    <span class="artdeco-entity-lockup__degree">· 2nd</span></div>
  <span data-anonymize="title">VP Sales</span>
  <a href="/sales/company/90${n}?_ntb=y" data-anonymize="company-name">Example Co ${n}</a>
  <span data-anonymize="location">Austin, Texas, United States</span>
  <input type="hidden" value="secret-hidden"><textarea>secret-note</textarea>
</div></li>`;

const salesSearch = (initial: number, total: number) => `<title>Sales Navigator</title><main>
  <div id="search-results-container" style="height:300px;overflow-y:auto"><ol id="list">
  ${Array.from({ length: initial }, (_, i) => lead(i + 1)).join("")}</ol><div style="height:2000px"></div></div></main>
  <script>
    const pane = document.getElementById("search-results-container"), list = document.getElementById("list");
    const lead = ${lead.toString().replace(/^\(n\) => /, "(n) => ")};
    let shown = ${initial};
    pane.addEventListener("scroll", () => setTimeout(() => {
      for (let i = 0; i < 5 && shown < ${total}; i++) list.insertAdjacentHTML("beforeend", lead(++shown));
    }, 20));
  </script>`;

describe("isLinkedInListUrl", () => {
  it.each([
    ["https://www.linkedin.com/sales/search/people?query=x", true],
    ["https://www.linkedin.com/sales/search/company?query=x", true],
    ["https://www.linkedin.com/sales/lists/people/123", true],
    ["https://www.linkedin.com/search/results/people/?keywords=cto", true],
    ["https://www.linkedin.com/in/someone/", false],
    ["https://www.linkedin.com/feed/", false],
    ["https://evil.example/sales/search/people", false],
  ])("%s -> %s", (url, expected) => expect(isLinkedInListUrl(url)).toBe(expected));
});

describe("extractLinkedInRows", () => {
  it("scrolls the Sales Navigator results pane until no more leads load, then reads each lead", async () => {
    const result = await extract("https://www.linkedin.com/sales/search/people?query=(x)&sessionId=abc123", salesSearch(5, 17));
    expect(result.kind).toBe("linkedin_sales_people");
    expect(result.url).toBe("https://www.linkedin.com/sales/search/people?query=%28x%29");
    expect(result.rows).toHaveLength(17);
    expect(result.rows[0]).toEqual({
      name: "Lead Person 1", profileUrl: "https://www.linkedin.com/sales/lead/ACwAA1", title: "VP Sales",
      company: "Example Co 1", location: "Austin, Texas, United States", degree: "2nd",
      accountName: "Example Co 1", accountUrl: "https://www.linkedin.com/sales/company/901",
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|tok1|_ntb/);
  });

  it("stops at the row cap", async () => {
    const result = await extract("https://www.linkedin.com/sales/search/people?query=x", salesSearch(5, 40),
      { idleMs: 300, maxMs: 3000, stepMs: 50, maxRows: 12 } as never);
    expect(result.rows).toHaveLength(12);
  });

  it("reads Sales Navigator account results", async () => {
    const account = (n: number) => `<li><div data-x-search-result="ACCOUNT">
      <a href="/sales/company/77${n}?_ntb=z"><span data-anonymize="company-name">Account ${n} Inc</span></a>
      <span data-anonymize="industry">Software Development</span><span data-anonymize="location">Denver, Colorado</span>
      <a href="/sales/search/people?companyIncluded=77${n}"><span data-anonymize="company-size">51-200 employees</span></a></div></li>`;
    const result = await extract("https://www.linkedin.com/sales/search/company?query=x",
      `<title>Accounts</title><main><ol>${account(1)}${account(2)}${account(3)}</ol></main>`);
    expect(result.kind).toBe("linkedin_sales_accounts");
    expect(result.rows[1]).toEqual({ name: "Account 2 Inc", accountUrl: "https://www.linkedin.com/sales/company/772",
      industry: "Software Development", location: "Denver, Colorado", employees: "51-200 employees" });
  });

  it("reads a Sales Navigator lead list table", async () => {
    const row = (n: number) => `<tr><td><a href="/sales/lead/ACwBB${n},NAME_SEARCH,q"><span data-anonymize="person-name">List Person ${n}</span></a>
      <span data-anonymize="title">Head of Ops</span></td>
      <td><a href="/sales/company/55${n}"><span data-anonymize="company-name">List Co ${n}</span></a></td>
      <td><span data-anonymize="location">Remote</span></td></tr>`;
    const result = await extract("https://www.linkedin.com/sales/lists/people/7001?sortCriteria=NAME",
      `<title>My list</title><main><table><thead><tr><th>Name</th><th>Account</th><th>Geography</th></tr></thead>
      <tbody>${row(1)}${row(2)}</tbody></table></main>`);
    expect(result.kind).toBe("linkedin_sales_list");
    expect(result.rows).toEqual([1, 2].map((n) => ({
      name: `List Person ${n}`, profileUrl: `https://www.linkedin.com/sales/lead/ACwBB${n}`, title: "Head of Ops",
      company: `List Co ${n}`, location: "Remote", accountName: `List Co ${n}`, accountUrl: `https://www.linkedin.com/sales/company/55${n}`,
    })));
  });

  it("reads LinkedIn people search results without relying on class names", async () => {
    const person = (n: number) => `<li><div><a href="https://www.linkedin.com/in/fake-person-${n}/?miniProfileUrn=urn%3Ali%3Asecret">
        <span aria-hidden="true">Fake Person ${n}</span><span class="visually-hidden">View Fake Person ${n}'s profile</span></a>
      <span><span aria-hidden="true">• 3rd+</span><span class="visually-hidden">3rd+ degree connection</span></span>
      <div>Chief Technology Officer at Sample Systems</div><div>Boulder, Colorado</div>
      <button>Connect</button></div></li>`;
    const result = await extract("https://www.linkedin.com/search/results/people/?keywords=cto",
      `<title>Search</title><main><ul>${person(1)}${person(2)}</ul></main>`);
    expect(result.kind).toBe("linkedin_people");
    expect(result.rows[0]).toEqual({
      name: "Fake Person 1", profileUrl: "https://www.linkedin.com/in/fake-person-1/", degree: "3rd+",
      title: "Chief Technology Officer at Sample Systems", location: "Boulder, Colorado", company: "Sample Systems",
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|View Fake|Connect/);
  });
});
