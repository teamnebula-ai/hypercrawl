import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { compactApplyResult, createServer } from "./index.js";

const SHOT = "A".repeat(38_000); // a realistic base64 PNG is tens of KB
const plan = {
  url: "https://fixture.test/apply",
  filledFields: [],
  unmatchedProfileKeys: [],
  submitTarget: {},
  screenshot: SHOT,
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

describe("hypercrawl_apply result payload", () => {
  it("returns the dry-run screenshot once, at the top level", async () => {
    const server = createServer({
      version: "test", tenantId: "t", registry: {} as never, fetchHtml: async () => "",
      executeApplication: async () => ({ mode: "dry-run" as const, plan, screenshot: SHOT, usdSpent: 0 }),
    });
    const client = new Client({ name: "t", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    closers.push(() => client.close(), () => server.close());

    const res = await client.callTool({
      name: "hypercrawl_apply",
      arguments: { url: plan.url, profile: { fields: { name: "Ada" } } },
    });
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    const parsed = JSON.parse(text) as { screenshot: string; plan: Record<string, unknown> };
    expect(parsed.screenshot).toBe(SHOT);
    expect(parsed.plan).not.toHaveProperty("screenshot");
    expect(text.split(SHOT).length - 1).toBe(1);
  });

  it("leaves a submitted result alone: its plan screenshot is the only copy of the filled form", () => {
    const submitted = {
      mode: "submitted" as const,
      plan,
      result: { finalUrl: "https://fixture.test/done", finalMarkdown: "ok", screenshot: "RESULT" },
      usdSpent: 0,
    };
    expect(compactApplyResult(submitted)).toEqual(submitted);
  });
});
