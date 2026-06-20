/**
 * @hypercrawl/agent — GATED real execute-application smoke (Batch 4, Testing §"Gated real
 * smoke, LOCAL fixture only").
 *
 * ‼️ NO EXTERNAL SUBMISSION. This test serves a LOCAL fixture application form from a LOCAL
 * Node http server, and the form posts to a LOCAL handler on that same server. We then run the
 * REAL orchestrator end-to-end through the production seam (`withDrivablePage` →
 * `createDriver`) on the real Puppeteer backend, and assert the hard invariant against the
 * LOCAL handler's received-payload log:
 *   - DRY-RUN (no confirm): fields are filled + a preview is returned, AND the local handler
 *     received NOTHING (the submit was never clicked).
 *   - confirm:true: the local handler received the expected payload EXACTLY once.
 *
 * It is SKIPPED automatically when Puppeteer's Chromium isn't installed (CI without the binary
 * stays green); on a dev box with chrome installed it actually launches and drives a real page.
 * The fixture is loaded over real HTTP from the local server (NOT setContent) so the form's
 * action posts back to the local handler — that round trip is exactly what proves "the handler
 * received nothing in dry-run / the payload once on confirm".
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  withDrivablePage,
  getBackend,
  type DrivablePage,
} from "@hypercrawl/core";
import { createDriver } from "./driver.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";
import type { Page as PuppeteerPage } from "puppeteer";
import {
  executeApplication,
  detectFormActionViaPage,
  type ExecuteApplicationConfig,
  type ExecuteApplicationRuntime,
} from "./execute-application.js";
import type { CreatorProfile } from "./field-map.js";
import type { PageDriver } from "./types.js";

/** Detect a real, installed Puppeteer Chromium without launching it. */
function puppeteerInstalled(): boolean {
  try {
    const p = getBackend("puppeteer").executablePath();
    return !!p && existsSync(p);
  } catch {
    return false;
  }
}
const INSTALLED = puppeteerInstalled();

// The LOCAL fixture form: a name + email field and a submit button, posting (urlencoded) to the
// LOCAL /submit handler on this same server. Loaded over real HTTP so the action round-trips.
const FORM_HTML = `<!doctype html><html><head><title>Local Apply</title></head><body>
  <h1>Local Application</h1>
  <form id="f" method="POST" action="/submit">
    <label for="name">Full Name</label>
    <input type="text" id="name" name="name" />
    <label for="email">Email</label>
    <input type="email" id="email" name="email" />
    <button type="submit">Submit Application</button>
  </form>
</body></html>`;

const PROFILE: CreatorProfile = {
  fields: { fullName: "Ada Lovelace", email: "ada@example.test" },
};

// The LOCAL handler's received-submission log: every POST /submit appends its decoded body.
// The invariant assertions read this — it must stay EMPTY through the dry-run run.
const received: Array<Record<string, string>> = [];

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  if (!INSTALLED) return;
  server = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(FORM_HTML);
      return;
    }
    if (req.method === "POST" && req.url === "/submit") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        // Record the decoded form payload so the test can assert exactly-once delivery.
        const params = new URLSearchParams(body);
        received.push(Object.fromEntries(params.entries()));
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><body><h1>Thanks for applying</h1></body></html>");
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}/`;
}, 60000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

/**
 * Build a real runtime that opens the fixture URL on the Puppeteer backend through the
 * production seam and wraps it in the backend-neutral `createDriver` (exactly what the MCP
 * default path does). No long-tail agent is wired (the form is fully covered by the
 * deterministic field-map), so the smoke exercises the field-map + gate + submit primitive
 * with NO model call.
 */
function realRuntime(): ExecuteApplicationRuntime {
  return {
    async open(config: ExecuteApplicationConfig): Promise<{
      driver: PageDriver;
      close: () => Promise<void>;
      detectFormAction?: () => Promise<string | undefined>;
    }> {
      const drivable: DrivablePage = await withDrivablePage({
        backend: "puppeteer",
        headless: true,
      });
      const rawPage = drivable.page as unknown as PuppeteerPage;
      await rawPage.goto(config.url, { waitUntil: "domcontentloaded" });
      const driverPage = createPuppeteerDriverPage(rawPage);
      const driver = createDriver(driverPage);
      // Wire the real form-action detector over the same DriverPage, mirroring the production
      // MCP path, so the dry-run plan's submitTarget.action reflects the fixture's action="/submit".
      return {
        driver,
        close: () => drivable.close(),
        detectFormAction: () => detectFormActionViaPage(driverPage),
      };
    },
  };
}

describe.skipIf(!INSTALLED)("executeApplication real smoke (LOCAL fixture + LOCAL handler)", () => {
  it(
    "dry-run fills the form + returns a preview, and the LOCAL handler receives NOTHING",
    async () => {
      received.length = 0;
      const out = await executeApplication(
        { url: baseUrl, profile: PROFILE /* confirm omitted → dry-run */ },
        realRuntime(),
      );

      expect(out.mode).toBe("dry-run");
      if (out.mode !== "dry-run") throw new Error("unreachable");
      // The deterministic field-map matched both common fields.
      expect(out.plan.filledFields.map((f) => f.profileKey).sort()).toEqual(["email", "fullName"]);
      // A submit control was detected (so a confirm run could proceed) — but NOT clicked.
      expect(out.plan.submitTarget.control?.name).toContain("Submit Application");
      // The form's action URL was detected via the wired page-level detector (best-effort).
      expect(out.plan.submitTarget.action ?? "").toMatch(/\/submit$/);
      expect(out.screenshot.length).toBeGreaterThan(0);

      // ‼️ THE INVARIANT: the local handler received nothing — no submit fired in dry-run.
      expect(received).toHaveLength(0);
    },
    90000,
  );

  it(
    "confirm:true submits to the LOCAL handler EXACTLY once with the expected payload",
    async () => {
      received.length = 0;
      const out = await executeApplication(
        { url: baseUrl, profile: PROFILE, confirm: true },
        realRuntime(),
      );

      expect(out.mode).toBe("submitted");
      if (out.mode !== "submitted") throw new Error("unreachable");
      expect(out.result.finalMarkdown).toContain("Thanks for applying");

      // Exactly one delivery, carrying the filled values.
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({ name: "Ada Lovelace", email: "ada@example.test" });
    },
    90000,
  );
});
