import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PageStateLabelFile } from "./labels.js";
import { inTuneSplit, runPageStateEval } from "./eval.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function setup() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pse-"));
  dirs.push(d);
  fs.mkdirSync(path.join(d, "raw"));
  const raw = (id: string, html: string, rendered?: string) => fs.writeFileSync(path.join(d, "raw", `${id}.json`), JSON.stringify({
    id, url: `https://${id}.test/`, finalUrl: `https://${id}.test/`, status: 200, capturedAt: "", headers: {}, html,
    ...(rendered ? { rendered: { finalUrl: `https://${id}.test/`, html: rendered } } : {}),
  }));
  raw("a", "content"); raw("b", "app_shell", "content"); raw("c", "blocked");
  const label = (pageId: string, view: "plain" | "rendered", l: string | null) => ({ pageId, url: `https://${pageId}.test/`, host: `${pageId}.test`, stratum: "spa", view, label: l, labeller: ["haiku:a", "haiku:b"], agreement: l ? "agreed" : "unresolved" });
  const file: PageStateLabelFile = {
    meta: { split: "dev", createdAt: "", models: {}, counts: {}, agreement: {}, kappa: 1, spendUsd: 0, maxUsd: 5 },
    labels: [label("a", "plain", "content"), label("b", "plain", "app_shell"), label("b", "rendered", "content"), label("c", "plain", "blocked"), label("c", "plain", null)] as PageStateLabelFile["labels"],
  };
  fs.writeFileSync(path.join(d, "labels.json"), JSON.stringify(file));
  return d;
}

describe("runPageStateEval", () => {
  it("scores each path on its own captures and returns plain JSON", () => {
    const d = setup();
    const echo = (c: { html: string }) => c.html as "content";
    const out = runPageStateEval({
      labelsPath: path.join(d, "labels.json"), corpusDir: d, resamples: 200,
      paths: { plain: { captures: "plain", classify: echo }, final: { captures: "final", classify: echo }, every: { captures: "all", classify: echo } },
    });
    expect(out.labels).toMatchObject({ captures: 4, unresolved: 1 });
    expect(out.paths.plain!.score.n).toBe(3);
    expect(out.paths.final!.score.n).toBe(3);
    expect(out.paths.every!.score.n).toBe(4);
    expect(out.paths.plain!.score.accuracy.value).toBe(1);
    expect(out.paths.final!.score.confusion.content!.content).toBe(2);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });
  it("scores a seeded host split: tune and held-back hosts partition the captures", () => {
    const d = setup();
    const echo = (c: { html: string }) => c.html as "content";
    const out = runPageStateEval({
      labelsPath: path.join(d, "labels.json"), corpusDir: d, resamples: 50,
      paths: { every: { captures: "all", classify: echo } }, split: { fraction: 0.5, seed: 3 },
    });
    const s = out.splits!;
    expect(s).toMatchObject({ fraction: 0.5, seed: 3 });
    expect(s.tune.hosts + s.held.hosts).toBe(3);
    expect(s.tune.captures + s.held.captures).toBe(4);
    expect(s.tune.paths.every!.score.n + s.held.paths.every!.score.n).toBe(4);
    for (const h of ["a.test", "b.test", "c.test"]) expect(typeof inTuneSplit(h, 0.5, 3)).toBe("boolean");
    expect(inTuneSplit("a.test", 0, 3)).toBe(false);
    expect(inTuneSplit("a.test", 1, 3)).toBe(true);
    const again = runPageStateEval({ labelsPath: path.join(d, "labels.json"), corpusDir: d, resamples: 50, paths: { every: { captures: "all", classify: echo } }, split: { fraction: 0.5, seed: 3 } });
    expect(again.splits!.tune.hosts).toBe(s.tune.hosts);
  });
  it("defaults to the HyperCrawl baseline paths", () => {
    const d = setup();
    const out = runPageStateEval({ labelsPath: path.join(d, "labels.json"), corpusDir: d, resamples: 50 });
    expect(Object.keys(out.paths)).toEqual(["plain-fetch", "rendered"]);
  });
});
