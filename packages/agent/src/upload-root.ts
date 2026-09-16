/**
 * The path guard for `hypercrawl_browser_upload`.
 *
 * Uploading is the one browser action that reads the HOST's filesystem and sends
 * what it finds to whatever site the session is on. An unguarded `paths` argument
 * would make the MCP server an arbitrary-file-read primitive with delivery
 * included: anything the service account can read — `~/.ssh/id_ed25519`, an env
 * file, a database dump — could be attached to a form on a site the caller
 * controls. The rest of the browser surface cannot do that, so the guard lives
 * here rather than being left to callers.
 *
 * The rule is one allowlisted root, set explicitly:
 *
 *     HYPERCRAWL_UPLOAD_ROOT=/var/lib/example-co-linkedin/uploads
 *
 * Unset means uploading is off. Fail-closed is deliberate — a default of "the
 * working directory" would arm the capability on every existing deployment the
 * moment this ships, which is not a decision a version bump should make.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

export type UploadPathCheck =
  | { ok: true; paths: string[] }
  | { ok: false; error: string };

/** The configured root, or null when uploading is disabled. */
export function uploadRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.HYPERCRAWL_UPLOAD_ROOT ?? "").trim();
  return raw === "" ? null : raw;
}

/**
 * Check every path against the upload root and return the resolved absolutes.
 *
 * Both the root and each path are resolved through `realpath` before comparison,
 * so a symlink inside the root that points outside it is rejected on where it
 * lands rather than accepted on where it sits. A plain string prefix test would
 * pass `/srv/uploads-secrets` against root `/srv/uploads`, so the comparison is
 * on path segments.
 */
export function resolveUploadPaths(
  paths: string[],
  env: NodeJS.ProcessEnv = process.env,
): UploadPathCheck {
  const root = uploadRoot(env);
  if (!root) {
    return {
      ok: false,
      error:
        "uploading is disabled; set HYPERCRAWL_UPLOAD_ROOT to the directory files may be read from",
    };
  }
  if (paths.length === 0) return { ok: false, error: "no paths given" };

  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(root));
  } catch {
    return { ok: false, error: `HYPERCRAWL_UPLOAD_ROOT does not exist: ${root}` };
  }

  const out: string[] = [];
  for (const p of paths) {
    if (!isAbsolute(p)) {
      return { ok: false, error: `path must be absolute: ${p}` };
    }
    let real: string;
    try {
      real = realpathSync(p);
    } catch {
      // Deliberately does not distinguish "missing" from "outside the root".
      // Either way the caller learns nothing about the host's filesystem.
      return { ok: false, error: `not readable inside the upload root: ${p}` };
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      return { ok: false, error: `not readable inside the upload root: ${p}` };
    }
    out.push(real);
  }
  return { ok: true, paths: out };
}
