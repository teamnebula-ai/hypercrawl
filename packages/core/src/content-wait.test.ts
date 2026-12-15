import { describe, expect, it } from "vitest";
import { waitForMainContent, type ContentWaitPage } from "./content-wait.js";

/** A page whose text probe answers `[main, body]` and whose DOM must not be read. */
function probeOnly(main: number, body: number): ContentWaitPage & { reads: number } {
  const p = {
    reads: 0,
    async content(): Promise<string> {
      p.reads++;
      return "<html><body></body></html>";
    },
    async evaluate(): Promise<unknown> {
      return [main, body];
    },
    async waitForTimeout(): Promise<void> {},
  };
  return p;
}

describe("waitForMainContent: cost on pages that already have text", () => {
  it("skips the DOM read and classifier when the body already has 400+ characters of text", async () => {
    const page = probeOnly(120, 450);
    const r = await waitForMainContent(page, { maxMs: 1_000 });
    expect(r).toEqual({ outcome: "content", waitedMs: 0 });
    expect(page.reads).toBe(0);
  });

  it("reads and classifies a page with almost no text", async () => {
    const page = probeOnly(0, 0);
    let t = 0;
    const r = await waitForMainContent(page, { maxMs: 1_000, intervalMs: 250, now: () => (t += 100) });
    expect(page.reads).toBeGreaterThan(0);
    expect(r.outcome).toBe("timeout");
  });
});
