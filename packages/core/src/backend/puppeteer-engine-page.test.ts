import { describe, it, expect, vi } from "vitest";
import "./registry.js"; // load the registry first: it constructs the backends that puppeteer.ts defines
import { createEnginePage } from "./puppeteer.js";

describe("createEnginePage", () => {
  it("forwards evaluate so captcha solving can run page-context expressions", async () => {
    // Captcha solving and the challenge pipeline call evaluate(expression) inside a
    // swallowing catch; a wrapper without it made those solves fail silently.
    const evaluate = vi.fn(async (expression: string) => `ran:${expression}`);
    const page = { evaluate } as unknown as Parameters<typeof createEnginePage>[0];
    const enginePage = createEnginePage(page) as unknown as { evaluate(expression: string): Promise<unknown> };
    expect(await enginePage.evaluate("1+1")).toBe("ran:1+1");
    expect(evaluate).toHaveBeenCalledWith("1+1");
  });
});
