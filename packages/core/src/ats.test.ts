import { describe, it, expect } from "vitest";
import {
  detectAts,
  jobsEndpoint,
  parseJobs,
  matchesHiringFingerprint,
  type AtsJob,
} from "./ats.js";

/**
 * Fixtures are trimmed from pages actually crawled on 2026-09-14, not invented. The
 * awkward shapes here (a board with no token, a component instead of a link, prose
 * that looks like a vendor name) are the ones that produced wrong answers in the field.
 */

// A careers page whose listings live inside an ADP web component. The roles are NOT in
// the HTML; the identifiers are. Rendering this page yields zero jobs and reads as
// "no openings" — the real board had eleven.
const ADP_COMPONENT = `
<h2>Job Board</h2>
<recruitment-current-openings cid="2bc5c215-45f7-45eb-ac14-3ff3df50c280"
  ccid="9202792485934_3" host="DP" locale="en_US" current-openings-count="11"
  total-openings="11" class="hydrated"></recruitment-current-openings>`;

// Greenhouse proven by gh_jid, with the token nowhere on the page because job posts
// are proxied through the company's own domain.
const GREENHOUSE_PROXIED = `
<a href="/job-post/?gh_jid=7979043003">Principal Systems Architect - Enterprise AI III</a>
<a href="/job-post/?gh_jid=7986726003">Forward Deployed Engineer III</a>`;

const GREENHOUSE_EMBED = `<div id="grnhse_app"></div>
<script src="https://boards.greenhouse.io/embed/job_board/js?for=darkwolfsolutions"></script>`;

// The regression that motivates domain-anchored matching: an earlier pass matched the
// bare substring "lever" here and reported this company as a Lever shop.
const TEAMTAILOR_WITH_LEVERAGE_PROSE = `
<p>We leverage technology, communications, data, and human-centered design.</p>
<link rel="stylesheet" href="https://assets-aws.teamtailor-cdn.com/assets/careersite-0a52459d.css">
<a href="https://careers.bixal.com/jobs">See our openings</a>`;

// arcfield.com. The tenant is `arcfield1`, which no derivation from the company domain
// produces — and because *.icims.com is wildcard DNS, a guessed `careers-arcfield`
// resolves happily and only fails at fetch time.
const ICIMS_SUFFIXED_TENANT = `
<a href="https://careers-arcfield1.icims.com/jobs/search?ss=1">Search all openings</a>`;

// valiantsolutions.com serves its asset hosts alongside the portal. Before the label
// denylist grew a `\d*`, `cdn02` was a candidate board name.
const ICIMS_WITH_CDN_HOSTS = `
<link rel="preconnect" href="https://cdn02.icims.com/">
<img src="https://images.icims.com/banner.png">
<a href="https://careers-valiantsolutions.icims.com/jobs/search">Open roles</a>`;

// mcdean.com answers on three iCIMS hosts. `careers-` is the primary; `intcareers-`
// returned byte-identical content when fetched on 2026-09-15, so treat it as an alias
// rather than a second board. The bare `mcdean.icims.com` is a different, jobless page
// — which is why the host must be used as found and never rebuilt from the tenant.
const ICIMS_MULTIPLE_PORTALS = `
<a href="https://intcareers-mcdean.icims.com/jobs/search">International</a>
<a href="https://careers-mcdean.icims.com/jobs/search">US careers</a>`;

// An iCIMS shop whose portal lives somewhere this page never names.
const ICIMS_MARKETING_ONLY = `
<p>Applicant tracking powered by <a href="https://www.icims.com/">iCIMS</a>.</p>`;

describe("detectAts", () => {
  it("reads cid and ccId out of an ADP web component", () => {
    const d = detectAts(ADP_COMPONENT);
    expect(d.vendor).toBe("adp");
    expect(d.token).toBe("2bc5c215-45f7-45eb-ac14-3ff3df50c280");
    expect(d.params?.ccId).toBe("9202792485934_3");
  });

  it("identifies Greenhouse from gh_jid even though the token is absent", () => {
    const d = detectAts(GREENHOUSE_PROXIED);
    expect(d.vendor).toBe("greenhouse");
    // Absence is the correct answer here, not a failure — and callers rely on it.
    expect(d.token).toBeUndefined();
  });

  it("extracts the Greenhouse board token from an embed script", () => {
    expect(detectAts(GREENHOUSE_EMBED)).toMatchObject({
      vendor: "greenhouse",
      token: "darkwolfsolutions",
    });
  });

  it("does NOT treat the word 'leverage' as Lever", () => {
    const d = detectAts(TEAMTAILOR_WITH_LEVERAGE_PROSE, "https://bixal.com/careers");
    expect(d.vendor).toBe("teamtailor");
    expect(d.params?.careersHost).toBe("careers.bixal.com");
  });

  it("pulls tenant, datacenter and site out of a Workday URL", () => {
    const d = detectAts(
      `<a href="https://intuitive.wd1.myworkdayjobs.com/en-US/irtc_careers">Careers</a>`,
    );
    expect(d).toMatchObject({
      vendor: "workday",
      token: "intuitive",
      params: { dc: "wd1", site: "irtc_careers" },
    });
  });

  it("recognizes Ashby and ApplicantPro boards", () => {
    expect(detectAts(`<a href="https://jobs.ashbyhq.com/e-source">Jobs</a>`)).toMatchObject({
      vendor: "ashby",
      token: "e-source",
    });
    expect(
      detectAts(`<a href="https://davidsontech.applicantpro.com/jobs/4188421">AI Engineer</a>`),
    ).toMatchObject({ vendor: "applicantpro", token: "davidsontech" });
  });

  it("keeps the iCIMS host verbatim instead of rebuilding it from the tenant", () => {
    const d = detectAts(ICIMS_SUFFIXED_TENANT);
    expect(d.vendor).toBe("icims");
    expect(d.params?.host).toBe("careers-arcfield1.icims.com");
    // The tenant is exposed for display, but it is NOT what addresses the board.
    expect(d.token).toBe("arcfield1");
  });

  it("skips iCIMS asset hosts, including numbered ones", () => {
    const d = detectAts(ICIMS_WITH_CDN_HOSTS);
    // cdn02 appears first in the HTML; picking by match order named it the board.
    expect(d.params?.host).toBe("careers-valiantsolutions.icims.com");
    expect(d.token).toBe("valiantsolutions");
  });

  it("prefers the primary careers- portal when a company runs several", () => {
    const d = detectAts(ICIMS_MULTIPLE_PORTALS);
    // `intcareers-mcdean` is first in the document, so document order alone would
    // pick it; the primary portal is the right default for a sweep.
    expect(d.params?.host).toBe("careers-mcdean.icims.com");
  });

  it("still reports iCIMS when only a marketing link is on the page", () => {
    const d = detectAts(ICIMS_MARKETING_ONLY);
    // "This is an iCIMS shop, portal elsewhere" is a finding worth keeping.
    expect(d.vendor).toBe("icims");
    expect(d.token).toBeUndefined();
    expect(d.params?.host).toBeUndefined();
  });

  it("returns unknown for a hand-rolled careers page", () => {
    const d = detectAts(`<h1>Careers</h1><p>Email us at talent@example.com</p>`);
    expect(d.vendor).toBe("unknown");
    expect(d.signals).toEqual([]);
  });
});

describe("jobsEndpoint", () => {
  it("builds the complete listing URL per vendor", () => {
    expect(jobsEndpoint({ vendor: "greenhouse", token: "darkwolfsolutions", signals: [] })).toBe(
      "https://boards-api.greenhouse.io/v1/boards/darkwolfsolutions/jobs",
    );
    expect(jobsEndpoint({ vendor: "lever", token: "acme", signals: [] })).toBe(
      "https://api.lever.co/v0/postings/acme?mode=json",
    );
    expect(
      jobsEndpoint({
        vendor: "adp",
        token: "2bc5c215-45f7-45eb-ac14-3ff3df50c280",
        params: { ccId: "9202792485934_3" },
        signals: [],
      }),
    ).toContain("cid=2bc5c215-45f7-45eb-ac14-3ff3df50c280&ccId=9202792485934_3");
  });

  it("addresses an iCIMS board at the host that was detected", () => {
    expect(
      jobsEndpoint({
        vendor: "icims",
        token: "arcfield1",
        params: { host: "careers-arcfield1.icims.com" },
        signals: [],
      }),
    ).toBe("https://careers-arcfield1.icims.com/jobs/search?ss=1");
    // A secondary portal keeps its own prefix — `careers-hotjobs-teksynap` is not a host.
    expect(
      jobsEndpoint({
        vendor: "icims",
        token: "hotjobs-teksynap",
        params: { host: "hotjobs-teksynap.icims.com" },
        signals: [],
      }),
    ).toBe("https://hotjobs-teksynap.icims.com/jobs/search?ss=1");
  });

  it("returns null rather than a guess when the identifier is missing", () => {
    // Greenhouse proven by gh_jid but no token: we must not fabricate a board name.
    expect(jobsEndpoint({ vendor: "greenhouse", signals: [] })).toBeNull();
    // ADP without ccId cannot be addressed.
    expect(jobsEndpoint({ vendor: "adp", token: "abc12345", signals: [] })).toBeNull();
    // Workday needs all three parts.
    expect(jobsEndpoint({ vendor: "workday", token: "intuitive", signals: [] })).toBeNull();
    // iCIMS with no tenant at all: a marketing link proves the vendor, not the board.
    expect(jobsEndpoint({ vendor: "icims", signals: [] })).toBeNull();
  });
});

describe("parseJobs", () => {
  it("normalizes a Greenhouse payload", () => {
    const payload = JSON.stringify({
      jobs: [
        {
          id: 7886757003,
          title: "AI Software Engineer",
          absolute_url: "https://job-boards.greenhouse.io/darkwolfsolutions/jobs/7886757003",
          location: { name: "Herndon, VA" },
          updated_at: "2026-08-18T12:00:00Z",
        },
      ],
    });
    expect(parseJobs("greenhouse", payload)).toEqual([
      {
        id: "7886757003",
        title: "AI Software Engineer",
        location: "Herndon, VA",
        url: "https://job-boards.greenhouse.io/darkwolfsolutions/jobs/7886757003",
        postedAt: "2026-08-18T12:00:00Z",
      },
    ]);
  });

  it("normalizes a Lever payload", () => {
    const payload = JSON.stringify([
      {
        id: "abc",
        text: "Machine Learning Engineer",
        categories: { location: "Remote" },
        hostedUrl: "https://jobs.lever.co/acme/abc",
        createdAt: 1757000000000,
      },
    ]);
    const jobs = parseJobs("lever", payload);
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.title).toBe("Machine Learning Engineer");
    expect(job.location).toBe("Remote");
    expect(job.postedAt).toMatch(/^2025-/);
  });

  it("parses a Teamtailor RSS feed including CDATA titles", () => {
    const rss = `<rss><channel>
      <item><title><![CDATA[Senior Data Engineer]]></title>
        <link>https://careers.bixal.com/jobs/1</link>
        <pubDate>Mon, 01 Sep 2026 10:00:00 GMT</pubDate></item>
      <item><title>Program Analyst</title><link>https://careers.bixal.com/jobs/2</link></item>
    </channel></rss>`;
    const jobs = parseJobs("teamtailor", rss);
    expect(jobs.map((j) => j.title)).toEqual(["Senior Data Engineer", "Program Analyst"]);
  });

  it("returns [] on malformed input instead of throwing", () => {
    // A sweep across hundreds of boards must survive one bad response.
    expect(parseJobs("greenhouse", "<html>404 Not Found</html>")).toEqual([]);
    expect(parseJobs("lever", "")).toEqual([]);
  });
});

describe("matchesHiringFingerprint", () => {
  const titles = (t: string[]): AtsJob[] => t.map((title) => ({ title }));

  it("fires on an AI role sitting inside a data/architecture cluster", () => {
    const r = matchesHiringFingerprint(
      titles([
        "AI Lead Software Architect - SME",
        "Senior Data Engineer",
        "Junior Data Engineer",
      ]),
    );
    expect(r.matches).toBe(true);
    expect(r.aiRoles).toHaveLength(1);
  });

  it("does NOT fire on a senior IC cluster with no AI role", () => {
    // The reference account's own board looks exactly like this today: eleven
    // principal/senior roles and no AI-platform req, because that seat is filled.
    // The cluster alone is not the signal — the AI req inside it is.
    const r = matchesHiringFingerprint(
      titles([
        "Principal Software Systems Architect",
        "Senior Data Engineer",
        "Principal Data Scientist",
        "Principal Data Analyst",
      ]),
    );
    expect(r.matches).toBe(false);
  });

  it("does NOT fire on a lone AI role with no supporting cluster", () => {
    expect(matchesHiringFingerprint(titles(["AI Engineer", "Office Manager"])).matches).toBe(
      false,
    );
  });

  it("does not mistake unrelated words for the AI signal", () => {
    // "Claims Adjuster" and "Retail Associate" contain neither token; a substring
    // match on "ai" would wrongly fire on "Claims".
    const r = matchesHiringFingerprint(titles(["Claims Adjuster", "Data Engineer"]));
    expect(r.matches).toBe(false);
  });
});
