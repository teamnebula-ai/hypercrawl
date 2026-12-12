import { describe, expect, it } from "vitest";
import { linkedInReadUrl } from "../../extension/src/linkedin-reader.js";
import { extractLinkedInJob, linkedInJobFields } from "./linkedin-job.js";
import { isLinkedInJobUrl, normalizeLinkedInReadUrl } from "./protocol.js";

const VIEW = "https://www.linkedin.com/jobs/view/4500535107/";
const SEARCH = "https://www.linkedin.com/jobs/search/?currentJobId=4500535107&keywords=staff%20engineer&location=Austin%2C%20TX&geoId=90000084&start=25&origin=JOB_SEARCH";
const COLLECTION = "https://www.linkedin.com/jobs/collections/recommended/?currentJobId=4500535107";

describe("LinkedIn job allowlist", () => {
  it.each([
    ["https://www.linkedin.com/jobs/view/4500535107/", VIEW],
    ["https://linkedin.com/jobs/view/4500535107", VIEW],
    ["https://www.linkedin.com/jobs/search/", "https://www.linkedin.com/jobs/search/"],
    ["https://www.linkedin.com/jobs/search/?currentJobId=4500535107", "https://www.linkedin.com/jobs/search/?currentJobId=4500535107"],
    ["https://www.linkedin.com/jobs/search/?origin=JOB_SEARCH&keywords=staff%20engineer&location=Austin%2C%20TX&geoId=90000084&start=25&currentJobId=4500535107", SEARCH],
    ["https://www.linkedin.com/jobs/search/?start=0&currentJobId=4500535107", "https://www.linkedin.com/jobs/search/?currentJobId=4500535107"],
    ["https://www.linkedin.com/jobs/collections/", "https://www.linkedin.com/jobs/collections/"],
    ["https://linkedin.com/jobs/collections/easy-apply", "https://www.linkedin.com/jobs/collections/easy-apply/"],
    [COLLECTION, COLLECTION],
  ])("allows %s", (input, canonical) => {
    expect(normalizeLinkedInReadUrl(input)).toBe(canonical);
    expect(linkedInReadUrl(input)).toBe(canonical);
    expect(isLinkedInJobUrl(input)).toBe(true);
  });

  it("drops tracking params LinkedIn adds after navigation, and refuses them on the request", () => {
    const landed = `${VIEW}?trk=public_jobs&trackingId=abc`;
    expect(normalizeLinkedInReadUrl(landed, { lenient: true })).toBe(VIEW);
    expect(linkedInReadUrl(landed, { lenient: true })).toBe(VIEW);
    expect(() => normalizeLinkedInReadUrl(landed)).toThrow("collector_url_not_allowed");
    expect(() => linkedInReadUrl(landed)).toThrow();
  });

  it.each([
    "https://www.linkedin.com/jobs/",
    "https://www.linkedin.com/jobs/view/not-an-id/",
    "https://www.linkedin.com/jobs/view/4500535107/apply/",
    "https://www.linkedin.com/jobs/search/?currentJobId=4500535107&redirect=https://evil.test/",
    "https://www.linkedin.com/jobs/search/?keywords=https://evil.test",
    "https://www.linkedin.com/jobs/search/?currentJobId=4500535107&currentJobId=1",
    "https://www.linkedin.com/jobs/search/?start=1001",
    "https://www.linkedin.com/jobs/collections/recommended/admin/",
    "https://www.linkedin.com/messaging/",
    "https://www.linkedin.com/logout",
    "https://www.linkedin.com/feed/?x=1",
    "https://www.linkedin.com/checkpoint/",
    "https://evil.linkedin.com/jobs/view/4500535107/",
    "https://www.linkedin.com/jobs/view/4500535107/#apply",
  ])("still rejects %s", (url) => {
    expect(() => normalizeLinkedInReadUrl(url)).toThrow("collector_url_not_allowed");
    expect(() => linkedInReadUrl(url)).toThrow();
    expect(isLinkedInJobUrl(url)).toBe(false);
  });
});

const JOB_HTML = `<main>
  <h1>Staff Engineer</h1>
  <div><a href="https://www.linkedin.com/company/acme/">Acme</a></div>
  <div><span>Austin, Texas, United States</span><span> · </span><span>Hybrid</span></div>
  <div>Full-time</div>
  <div>$180,000 - $220,000 a year</div>
  <div>Posted 2 days ago</div>
  <span>Easy Apply</span>
  <h2>About the job</h2>
  <div><p>Build the platform.</p><p>You will lead a team.</p></div>
</main>`;

describe("extractLinkedInJob", () => {
  it("reads a job detail from the page", () => {
    expect(extractLinkedInJob(JOB_HTML)).toEqual({
      title: "Staff Engineer",
      company: "Acme",
      companyUrl: "https://www.linkedin.com/company/acme/",
      location: "Austin, Texas, United States",
      workplaceType: "Hybrid",
      employmentType: "Full-time",
      pay: "$180,000 - $220,000 a year",
      postedDate: "Posted 2 days ago",
      description: "Build the platform.\nYou will lead a team.",
      easyApply: true,
      applyUrl: "",
    });
    expect(linkedInJobFields(VIEW, JOB_HTML).job?.title).toBe("Staff Engineer");
    expect(linkedInJobFields("https://www.linkedin.com/in/someone/", JOB_HTML)).toEqual({});
  });

  it("keeps an external apply URL and does not call Easy Apply", () => {
    const html = `<main><h1>Designer</h1><a href="https://www.linkedin.com/company/studio/">Studio</a>
      <a href="https://www.linkedin.com/safety/go/?url=${encodeURIComponent("https://boards.greenhouse.io/studio/jobs/1")}">Apply</a>
      <h2>About the job</h2><p>${"Design the product. ".repeat(8)}</p></main>`;
    const job = extractLinkedInJob(html);
    expect(job).toMatchObject({
      title: "Designer",
      company: "Studio",
      easyApply: false,
      applyUrl: "https://boards.greenhouse.io/studio/jobs/1",
    });
  });

  it("returns null when the page has no job title", () => {
    expect(extractLinkedInJob("<main><p>No results</p></main>")).toBeNull();
  });
});
