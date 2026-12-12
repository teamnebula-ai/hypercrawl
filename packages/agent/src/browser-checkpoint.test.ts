import { describe, expect, it, vi } from "vitest";
import {
  browserCheckpointAdvisory,
  collectBrowserCheckpointEvidence,
  isUsableBrowserCheckpoint,
  type BrowserCheckpointEvidence,
} from "./browser-checkpoint.js";
import type { DriverPage } from "@hypercrawl/core";

function fakePage(raw: unknown): DriverPage {
  return {
    url: () => "https://example.test/app?session=secret#fragment",
    title: async () => "Example app",
    content: async () => "",
    goto: async () => {},
    evaluate: async <T>() => raw as T,
    resolve: async () => null,
    mouseClick: async () => {},
    mouseMove: async () => {},
    mouseDoubleClick: async () => {},
    mouseDrag: async () => {},
    mouseWheel: async () => {},
    keyboardType: async () => {},
    keyboardPress: async () => {},
    newTab: async () => fakePage({}),
    bringToFront: async () => {},
    isClosed: () => false,
    screenshotPng: async () => Buffer.from("png"),
  };
}

const evidence: BrowserCheckpointEvidence = {
  goal: "collect the article titles",
  url: "https://example.test/articles",
  title: "Articles",
  visibleText: "Article one Article two",
  headings: ["Articles"],
  interactiveLabels: ["Next"],
  recentAction: "scroll down",
};

const answer = {
  id: "decision-browser-1",
  answers: {
    checkpoint: {
      type: "choice",
      choice: "continue_scroll",
      confidence: 0.91,
      probabilities: {
        extract_now: 0.03,
        continue_scroll: 0.91,
        open_next: 0.02,
        expand_content: 0.01,
        retry_capture: 0.01,
        stop_blocked: 0.01,
        needs_review: 0.01,
      },
    },
  },
  usage: { cost: 0.00002 },
};

describe("browser checkpoint evidence", () => {
  it("bounds visible text and labels and removes URL query data", async () => {
    const page = fakePage({
      visibleText: "word ".repeat(10_000),
      headings: ["Heading", "Heading", ""],
      interactiveLabels: ["Next", "Next", "button".repeat(100)],
    });
    const collected = await collectBrowserCheckpointEvidence(page, {
      goal: "goal ".repeat(1_000),
      recentAction: "scroll down",
    });

    expect(collected.url).toBe("https://example.test/app");
    expect(collected.visibleText.length).toBeLessThanOrEqual(12_000);
    expect(collected.goal.length).toBeLessThanOrEqual(2_000);
    expect(collected.headings).toEqual(["Heading"]);
    expect(collected.interactiveLabels).toContain("Next");
    expect(JSON.stringify(collected)).not.toContain("session=secret");
  });
});

describe("browser checkpoint acceptance policy", () => {
  it("accepts only a confident recommendation with a clear probability lead", () => {
    expect(
      isUsableBrowserCheckpoint({
        recommendation: "continue_scroll",
        confidence: 0.91,
        probabilities: answer.answers.checkpoint.probabilities,
      }),
    ).toBe(true);
    expect(
      isUsableBrowserCheckpoint({
        recommendation: "continue_scroll",
        confidence: 0.79,
        probabilities: answer.answers.checkpoint.probabilities,
      }),
    ).toBe(false);
    expect(browserCheckpointAdvisory({ recommendation: "needs_review", confidence: 0.99 })).toBeUndefined();
  });
});
