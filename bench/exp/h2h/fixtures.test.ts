import { describe, expect, it } from "vitest";
import { actionEnv } from "./fixtures.js";
import type { CallRecord } from "./session.js";
import { actionTasks } from "./tasks.js";

const authored: CallRecord = { tool: "hypercrawl_act", args: { action: "script", author: true }, isError: false, text: "{}", ms: 1 };

describe("actionEnv", () => {
  it("two tasks on the same script get different inputs (the receipts store is durable across tasks)", async () => {
    const [v1, minor] = ["v1", "minor"].map((v) => actionTasks().find((t) => t.scriptId === "x.post" && t.variant === v)!);
    const a = await actionEnv(v1!, "run");
    const b = await actionEnv(minor!, "run");
    try {
      expect(a.given.inputs).not.toEqual(b.given.inputs);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("logged_out: the script is authored signed in, and the session signs out right after", async () => {
    const task = actionTasks().find((t) => t.variant === "logged_out")!;
    const env = await actionEnv(task, "run");
    try {
      const home = `${String(env.given.base)}/home`;
      expect((await fetch(home, { redirect: "manual" })).status).toBe(200);
      env.afterCall?.(authored);
      expect((await fetch(home, { redirect: "manual" })).status).toBe(302);
    } finally {
      await env.close();
    }
  });
});
