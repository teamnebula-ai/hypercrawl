/**
 * Real browser + configured native Codex vision. Skipped unless HYPERCRAWL_E2E_CODEX=1.
 * Opt-in requires the existing strict native route, bearer and installed Puppeteer.
 * Four HTTP sends and a per-send timeout bound execution; native usage is reported as
 * zero, so maxUsd is NOT a billing ceiling. No alternate provider or fake model reply.
 */
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { getBackend } from "@hypercrawl/core";
import { runVisionLoop } from "./vision-loop.js";
import { createHermesComputerUseTransport } from "./vision-transport-hermes.js";
import { codexLiveConfig, codexLiveEnabled, observeCodexFetch } from "./test-helpers/codex-live.js";

describe.skipIf(!codexLiveEnabled(process.env))("vision loop real Codex smoke (explicit opt-in)", () => {
  it("reads a real page through the configured Codex native vision route", async () => {
    const config = codexLiveConfig(process.env);
    const executable = getBackend("puppeteer").executablePath();
    expect(executable && existsSync(executable), "Opted-in live test requires Puppeteer").toBeTruthy();
    const observed = observeCodexFetch({ baseUrl: config.baseUrl, image: true });
    const dataUrl = "data:text/html," + encodeURIComponent(
      "<!doctype html><title>Smoke</title><body style='font:48px sans-serif'>HELLO VISION</body>",
    );
    const result = await runVisionLoop({
      goal: "Read the page and report the large heading text, then stop.",
      url: dataUrl, backend: "puppeteer", headless: true, maxSteps: 4, maxUsd: 0.5,
      transport: createHermesComputerUseTransport({ ...config, maxTokens: 512, timeoutMs: 25_000, fetchImpl: observed.fetchImpl }),
    });
    expect(["end_turn", "max_steps", "max_usd"]).toContain(result.stoppedReason);
    expect(result.steps).toBeGreaterThanOrEqual(1);
    expect(typeof result.finalUrl).toBe("string");
    expect(result.usdSpent).toBeGreaterThanOrEqual(0);
    expect(result.finalText).toContain("HELLO VISION");
    expect(observed.attempts).toBeGreaterThanOrEqual(1);
    expect(observed.attempts).toBeLessThanOrEqual(4);
    expect(observed.observations).toHaveLength(observed.attempts);
    expect(observed.observations.every((x) => x.status === 200 && x.via === "codex" && x.image)).toBe(true);
    console.info("LIVE_CODEX_RECEIPT", JSON.stringify({ kind: "vision", attempts: observed.attempts,
      observations: observed.observations }));
  }, 120_000);
});
