import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importLinkedInLogin, LinkedInLoginSchema, storedLinkedInSession } from "./linkedin-local-login.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fakeUvx(script: string): Promise<{ command: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "linkedin-login-"));
  dirs.push(dir);
  const command = join(dir, "uvx");
  await writeFile(command, `#!/bin/sh\ncd "${dir}"\n${script}\n`);
  await chmod(command, 0o755);
  return { command, dir };
}
const cookies = [{ name: "li_at", value: "fixture-secret", domain: ".linkedin.com", path: "/", expires: 1893456000, httpOnly: true, secure: true, sameSite: "None" as const },
  { name: "lang", value: "v=2", domain: ".linkedin.com", path: "/", sameSite: "unspecified" as const }];
const never = new AbortController().signal;

describe("importing the extension's LinkedIn login", () => {
  it("pins the package and passes cookies on stdin only, in upstream's shape", async () => {
    const { command, dir } = await fakeUvx('printf "%s\\n" "$@" > args; cat > stdin');
    expect(await importLinkedInLogin(command, cookies, "old", never)).toBe("accepted");
    const args = await readFile(join(dir, "args"), "utf8");
    expect(args.startsWith("--from\nmcp-server-linkedin@4.23.3\npython\n-c\n")).toBe(true);
    expect(args).not.toContain("fixture-secret");
    expect(JSON.parse(await readFile(join(dir, "stdin"), "utf8"))).toEqual({ generation: "old", cookies: [
      { name: "li_at", value: "fixture-secret", domain: ".linkedin.com", path: "/", expires: 1893456000, secure: true, http_only: true, same_site: "None" },
      { name: "lang", value: "v=2", domain: ".linkedin.com", path: "/", expires: -1, secure: true, http_only: false, same_site: "Lax" },
    ] });
  });

  it.each([["3", "rejected"], ["4", "busy"], ["1", "failed"]])("reads exit code %s as %s", async (code, outcome) => {
    expect(await importLinkedInLogin((await fakeUvx(`exit ${code}`)).command, cookies, undefined, never)).toBe(outcome);
  });

  it("fails when the command is missing, takes too long, or the broker stops", async () => {
    expect(await importLinkedInLogin("/nonexistent/uvx", cookies, undefined, never)).toBe("failed");
    const { command } = await fakeUvx("exec sleep 30");
    expect(await importLinkedInLogin(command, cookies, undefined, never, 50)).toBe("failed");
    const stop = new AbortController();
    const running = importLinkedInLogin(command, cookies, undefined, stop.signal);
    stop.abort();
    expect(await running).toBe("failed");
  });

  it("accepts only LinkedIn cookies that include a login", () => {
    expect(LinkedInLoginSchema.safeParse(cookies).success).toBe(true);
    for (const bad of [[], [cookies[1]], [{ ...cookies[0], value: "" }], [...cookies, { ...cookies[0], domain: ".evil-linkedin.com" }], [...cookies, { ...cookies[0], domain: "linkedin.com.evil.test" }]]) {
      expect(LinkedInLoginSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("reads which session is stored, and none from a missing or broken file", async () => {
    const { dir } = await fakeUvx("");
    const path = join(dir, "source-state.json");
    expect(await storedLinkedInSession(path)).toBeUndefined();
    await writeFile(path, "{");
    expect(await storedLinkedInSession(path)).toBeUndefined();
    await writeFile(path, JSON.stringify({ version: 1, login_generation: "g1" }));
    expect(await storedLinkedInSession(path)).toBe("g1");
  });
});
