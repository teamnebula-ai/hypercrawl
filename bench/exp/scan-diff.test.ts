import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  parseArgs,
  renderScan,
  resolveCommits,
  scanCommits,
  scanLine,
  scanPath,
  validateAllowlist,
} from "./scan-diff.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Secret-shaped strings are assembled at run time so this file never contains one itself.
const SK = "sk-" + "ant-" + "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z";
const AWS = "AKIA" + "Z7QW3ER5TY8UI2OP";
const GH = "ghp" + "_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const PEM = "-----BEGIN " + "RSA PRIVATE KEY-----";
const BEARER = "Authorization: Bearer " + "eyJhbGciOiJIUzI1NiJ9.abcdef123456.ghijkl7890";
const ASSIGN = 'const apiKey = "' + "q8Zt4Wm1Lp7Xc2Vb9Nn5Rr3Kk6" + '";';
const HOME_MAC = "/" + "Users" + "/alice/dev/x";
const HOME_LINUX = "/" + "home" + "/bob/.cache";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  }).trim();
}

function mkRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scan-repo-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  const commit = (subject: string, files: Record<string, string | Buffer | null>): string => {
    for (const [p, body] of Object.entries(files)) {
      const abs = join(dir, p);
      if (body === null) rmSync(abs, { force: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, body);
      }
    }
    git(dir, "add", "-A", "-f");
    git(dir, "commit", "-q", "--allow-empty", "-m", subject);
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, commit };
}

describe("line and path rules", () => {
  it("finds secret-like strings", () => {
    const rules = (s: string) => scanLine(s).map((f) => f.rule);
    expect(rules(`key = ${SK}`)).toContain("secret:sk-key");
    expect(rules(AWS)).toContain("secret:aws-key");
    expect(rules(GH)).toContain("secret:github-token");
    expect(rules(PEM)).toContain("secret:private-key");
    expect(rules(BEARER)).toContain("secret:bearer");
    expect(rules(ASSIGN)).toContain("secret:assignment");
  });

  it("finds absolute home paths", () => {
    expect(scanLine(`cd ${HOME_MAC}`).map((f) => f.rule)).toEqual(["home-path"]);
    expect(scanLine(`ls ${HOME_LINUX}`).map((f) => f.rule)).toEqual(["home-path"]);
  });

  it("leaves placeholders, templates and short tokens alone", () => {
    for (const s of [
      "headers: { Authorization: `Bearer ${token}` }",
      'Authorization: "Bearer <your-key>"',
      "const prefix = 'sk-';",
      "the /Users/<name> path",
      "path: /home/runner/work",
      "process.env.ANTHROPIC_API_KEY",
      'const apiKey = "your-api-key-goes-here-xxxx";',
      'password: "password"',
    ])
      expect(scanLine(s), s).toEqual([]);
  });

  it("flags env files, hosted.json and saved browser sessions by path", () => {
    expect(scanPath(".env")).toBe("env-file");
    expect(scanPath("deploy/.env.production")).toBe("env-file");
    expect(scanPath(".env.example")).toBe(null);
    expect(scanPath("packages/extension/hosted.json")).toBe("hosted-json");
    expect(scanPath("data/cookies.json")).toBe("browser-session");
    expect(scanPath("x/storage-state.json")).toBe("browser-session");
    expect(scanPath("playwright-profiles/acct/Default/Cookies")).toBe("browser-session");
    expect(scanPath("packages/mcp-server/src/session-store.ts")).toBe(null);
    expect(scanPath("packages/core/src/cookies.ts")).toBe(null);
  });

  it("validates allowlist entries", () => {
    expect(() => validateAllowlist([{ rule: "home-path", match: "/home/node", reason: "" }])).toThrow(/reason/);
    expect(() => validateAllowlist([{ rule: "home-path", reason: "too broad" }])).toThrow(/file or match/);
    expect(validateAllowlist([{ rule: "home-path", match: "^/home/node$", reason: "docker image user" }])).toHaveLength(1);
  });

  it("the committed allowlist is valid", () => {
    validateAllowlist(JSON.parse(readFileSync(resolve(REPO_ROOT, "bench/scan-allowlist.json"), "utf8")));
  });
});

describe("scanCommits on a throwaway repo", () => {
  it("reports every kind, including a secret removed later in the range, and never prints a secret", () => {
    const r = mkRepo();
    const base = r.commit("chore: base", { "README.md": "hi\n" });
    const s1 = r.commit("feat: key", { "src/a.ts": `export const k = "${SK}";\n` });
    r.commit("fix: drop key", { "src/a.ts": "export const k = process.env.K;\n" });
    const s2 = r.commit("chore: env", { ".env": "X=1\n", "packages/extension/hosted.json": "{}\n" });
    const s3 = r.commit("docs: path", { "docs/x.md": `see ${HOME_MAC}\n` });
    const s4 = r.commit("chore: big", { "data/big.bin": Buffer.alloc(1_100_000, 7) });
    r.commit("chore: ok", { "src/b.ts": "export const ok = 1;\n" });
    const shas = resolveCommits(r.dir, { range: `${base}..HEAD` });
    expect(shas).toHaveLength(6);
    const findings = scanCommits(r.dir, shas, []);
    const got = findings.map((f) => [f.sha, f.rule, f.file]);
    expect(got).toContainEqual([s1, "secret:sk-key", "src/a.ts"]);
    expect(got).toContainEqual([s2, "env-file", ".env"]);
    expect(got).toContainEqual([s2, "hosted-json", "packages/extension/hosted.json"]);
    expect(got).toContainEqual([s3, "home-path", "docs/x.md"]);
    expect(got).toContainEqual([s4, "large-file", "data/big.bin"]);
    expect(findings).toHaveLength(5);
    const md = renderScan(findings, "test");
    expect(md).not.toContain(SK);
    expect(md).not.toContain("alice");
    expect(md).toMatch(/FAIL/);
  });

  it("an allowlist entry marks a finding allowed and prints its reason", () => {
    const r = mkRepo();
    const base = r.commit("chore: base", { "README.md": "hi\n" });
    r.commit("docs: docker", { "Dockerfile": `WORKDIR ${HOME_LINUX}\n` });
    const f = scanCommits(r.dir, resolveCommits(r.dir, { range: `${base}..HEAD` }), [
      { rule: "home-path", match: "^/home/bob$", file: "^Dockerfile$", reason: "image user" },
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]!.allowed).toBe("image user");
    expect(renderScan(f, "x")).toMatch(/PASS/);
    expect(renderScan(f, "x")).toContain("image user");
  });

  it("--last N scans the N most recent commits from a head", () => {
    const r = mkRepo();
    r.commit("a", { "a.txt": "a\n" });
    const b = r.commit("b", { "b.txt": "b\n" });
    const c = r.commit("c", { "c.txt": "c\n" });
    expect(resolveCommits(r.dir, { last: 2, head: c })).toEqual([b, c]);
  });

  it("parses arguments", () => {
    expect(parseArgs(["--range", "a..b"]).range).toBe("a..b");
    expect(parseArgs(["--last", "30", "--head", "cdd9895"])).toMatchObject({ last: 30, head: "cdd9895" });
    expect(() => parseArgs([])).toThrow(/--range or --last/);
  });
});
