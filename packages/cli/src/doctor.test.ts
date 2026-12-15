import { describe, expect, it } from "vitest";
import { doctorCmd, formatDoctor, runDoctor, type DoctorDeps } from "./doctor.js";

const healthy: DoctorDeps = {
  nodeVersion: "22.11.0",
  browserPath: async () => "/opt/chromium/chrome",
  fileExists: () => true,
  probeDb: async () => {},
};

function status(report: Awaited<ReturnType<typeof runDoctor>>, id: string) {
  return report.checks.find((c) => c.id === id)?.status;
}

describe("doctor", () => {
  it("passes a minimal local setup with warnings only", async () => {
    const report = await runDoctor({ HYPERCRAWL_LLM: "1", ANTHROPIC_API_KEY: "sk-test-123", HYPERCRAWL_BRIDGE_TOKEN: "b".repeat(32) }, healthy);
    expect(report.ok).toBe(true);
    expect(status(report, "node")).toBe("pass");
    expect(status(report, "browser")).toBe("pass");
    expect(status(report, "db")).toBe("warn");
    expect(status(report, "llm:anthropic")).toBe("pass");
    expect(status(report, "bridge")).toBe("pass");
    expect(status(report, "egress")).toBe("pass");
  });

  it("fails on old Node, a missing browser and invalid config, with a fix for each", async () => {
    const report = await runDoctor(
      { HYPERCRAWL_HTTP_PORT: "eighty" },
      { ...healthy, nodeVersion: "20.1.0", browserPath: async () => null },
    );
    expect(report.ok).toBe(false);
    for (const id of ["node", "browser", "config:HYPERCRAWL_HTTP_PORT"]) {
      const c = report.checks.find((x) => x.id === id);
      expect(c?.status, id).toBe("fail");
      expect(c?.fix, id).toBeTruthy();
    }
  });

  it("reports an unreachable database without leaking the connection string", async () => {
    const url = "postgres://svc:hunter2-secret@db.example.invalid:5432/hc";
    const report = await runDoctor({ DATABASE_URL: url }, {
      ...healthy,
      probeDb: async () => { throw Object.assign(new Error(`connect ECONNREFUSED for ${url}`), { code: "ECONNREFUSED" }); },
    });
    expect(status(report, "db")).toBe("fail");
    const text = formatDoctor(report) + JSON.stringify(report);
    expect(text).not.toContain("hunter2-secret");
    expect(text).not.toContain(url);
  });

  it("never prints secret values", async () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-very-secret-value",
      HYPERCRAWL_MCP_TOKEN: "short-tok",
      HYPERCRAWL_BRIDGE_TOKEN: "bridge-secret-value-xyz",
      HYPERCRAWL_OAUTH_SECRET: "too-short-oauth",
      HERMES_LLM_TOKEN: "hermes-secret-tok",
      HYPERCRAWL_PROXIES: "http://u:proxy-pass@proxy.invalid:1",
      HYPERCRAWL_LLM_PROVIDER: "auto",
      HERMES_LLM_URL: "https://hermes.invalid",
      HYPERCRAWL_LLM: "1", // so the model checks that print key lengths run
    };
    const { output } = await doctorCmd(env, {}, healthy);
    const { output: json } = await doctorCmd(env, { json: true }, healthy);
    for (const secret of ["sk-ant-very-secret-value", "short-tok", "bridge-secret-value-xyz", "too-short-oauth", "hermes-secret-tok", "proxy-pass"]) {
      expect(output).not.toContain(secret);
      expect(json).not.toContain(secret);
    }
    expect(output).toContain("set (24 chars)");
  });

  it("fails a public bind with no credentials, private egress or open bridge", async () => {
    const report = await runDoctor({
      HYPERCRAWL_HTTP_HOST: "0.0.0.0",
      HYPERCRAWL_ALLOW_PRIVATE_NETWORK: "1",
      HYPERCRAWL_WS_HOST: "0.0.0.0",
    }, healthy);
    expect(status(report, "auth")).toBe("fail");
    expect(status(report, "egress")).toBe("fail");
    expect(status(report, "bridge")).toBe("fail");
    expect(status(report, "hosts")).toBe("warn");
  });

  it("fails OAuth without its prerequisites and hermes without a URL", async () => {
    const report = await runDoctor({ HYPERCRAWL_OAUTH_ENABLED: "1", HYPERCRAWL_LLM: "1", HYPERCRAWL_LLM_PROVIDER: "hermes" }, healthy);
    expect(status(report, "auth:oauth")).toBe("fail");
    expect(status(report, "llm")).toBe("fail");
  });

  it("returns exit code 1 on failure and JSON when asked", async () => {
    const res = await doctorCmd({}, { json: true }, { ...healthy, nodeVersion: "18.0.0" });
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.output);
    expect(parsed.ok).toBe(false);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect((await doctorCmd({ HYPERCRAWL_BRIDGE_TOKEN: "x".repeat(30) }, {}, healthy)).exitCode).toBe(0);
  });

  it("flags removed GHOST_* variables", async () => {
    const report = await runDoctor({ GHOST_WS_PORT: "9000" }, healthy);
    expect(status(report, "config:GHOST_WS_PORT")).toBe("warn");
  });
});

describe("doctor and the HYPERCRAWL_LLM opt-in", () => {
  it("warns when a model credential is set but the LLM rungs are off (the default)", async () => {
    const report = await runDoctor({ ANTHROPIC_API_KEY: "sk-test-123" }, healthy);
    const llm = report.checks.find((c) => c.id === "llm");
    expect(llm?.status).toBe("warn");
    expect(llm?.summary).toMatch(/HYPERCRAWL_LLM/);
    expect(llm?.fix).toMatch(/HYPERCRAWL_LLM=1/);
    expect(status(report, "llm:anthropic")).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("sk-test-123");
  });

  it("passes quietly with no model configured and the rungs off", async () => {
    const report = await runDoctor({}, healthy);
    const llm = report.checks.find((c) => c.id === "llm");
    expect(llm?.status).toBe("pass");
    expect(llm?.summary).toMatch(/off/i);
    expect(status(report, "llm:anthropic")).toBeUndefined();
  });

  it("with the rungs on and no key, the fix names everything still needed", async () => {
    const report = await runDoctor({ HYPERCRAWL_LLM: "1" }, healthy);
    const c = report.checks.find((x) => x.id === "llm:anthropic");
    expect(c?.status).toBe("warn");
    expect(c?.fix).toMatch(/ANTHROPIC_API_KEY/);
  });
});
