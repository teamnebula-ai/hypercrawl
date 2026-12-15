import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveUploadPaths, uploadRoot } from "./upload-root.js";

describe("upload path guard", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(() => {
    // realpath because macOS hands out /var/... which is a symlink to /private/var,
    // and the guard compares resolved paths.
    base = realpathSync(mkdtempSync(join(tmpdir(), "hc-upload-")));
    root = join(base, "uploads");
    outside = join(base, "secrets");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(root, "photo.jpg"), "jpg");
    writeFileSync(join(outside, "id_ed25519"), "PRIVATE KEY");
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("is off unless a root is configured", () => {
    // Fail-closed: shipping this must not arm uploading on existing deployments.
    expect(uploadRoot({})).toBeNull();
    const got = resolveUploadPaths([join(root, "photo.jpg")], {});
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain("uploading is disabled");
  });

  it("accepts a file inside the root and returns it resolved", () => {
    const got = resolveUploadPaths([join(root, "photo.jpg")], {
      HYPERCRAWL_UPLOAD_ROOT: root,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.paths).toEqual([join(root, "photo.jpg")]);
  });

  it("refuses a file outside the root", () => {
    const got = resolveUploadPaths([join(outside, "id_ed25519")], {
      HYPERCRAWL_UPLOAD_ROOT: root,
    });
    expect(got.ok).toBe(false);
  });

  it("refuses traversal out of the root", () => {
    const got = resolveUploadPaths([join(root, "..", "secrets", "id_ed25519")], {
      HYPERCRAWL_UPLOAD_ROOT: root,
    });
    expect(got.ok).toBe(false);
  });

  it("refuses a symlink that lands outside the root", () => {
    // The path sits inside the root; what it points at does not. Resolving before
    // comparing is the whole reason realpath is used on each path.
    const link = join(root, "innocent.jpg");
    symlinkSync(join(outside, "id_ed25519"), link);
    const got = resolveUploadPaths([link], { HYPERCRAWL_UPLOAD_ROOT: root });
    expect(got.ok).toBe(false);
  });

  it("refuses a sibling directory sharing the root's name prefix", () => {
    // A string startsWith test would let /…/uploads-secrets through against
    // root /…/uploads, which is why the comparison is on path segments.
    const sneaky = `${root}-secrets`;
    mkdirSync(sneaky);
    writeFileSync(join(sneaky, "x.jpg"), "x");
    const got = resolveUploadPaths([join(sneaky, "x.jpg")], {
      HYPERCRAWL_UPLOAD_ROOT: root,
    });
    expect(got.ok).toBe(false);
  });

  it("refuses a relative path", () => {
    const got = resolveUploadPaths(["photo.jpg"], { HYPERCRAWL_UPLOAD_ROOT: root });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain("absolute");
  });

  it("refuses an empty list", () => {
    expect(resolveUploadPaths([], { HYPERCRAWL_UPLOAD_ROOT: root }).ok).toBe(false);
  });

  it("rejects the whole call when any one path is outside the root", () => {
    const got = resolveUploadPaths(
      [join(root, "photo.jpg"), join(outside, "id_ed25519")],
      { HYPERCRAWL_UPLOAD_ROOT: root },
    );
    expect(got.ok).toBe(false);
  });

  it("does not say whether a rejected path exists", () => {
    // Same message either way, so the guard is not a probe for the host's layout.
    const real = resolveUploadPaths([join(outside, "id_ed25519")], {
      HYPERCRAWL_UPLOAD_ROOT: root,
    });
    const missing = resolveUploadPaths([join(outside, "nothing-here")], {
      HYPERCRAWL_UPLOAD_ROOT: root,
    });
    expect(real.ok).toBe(false);
    expect(missing.ok).toBe(false);
    if (!real.ok && !missing.ok) {
      expect(real.error.replace(/id_ed25519/, "X")).toEqual(
        missing.error.replace(/nothing-here/, "X"),
      );
    }
  });

  it("reports a misconfigured root rather than silently allowing", () => {
    const got = resolveUploadPaths([join(root, "photo.jpg")], {
      HYPERCRAWL_UPLOAD_ROOT: join(base, "no-such-dir"),
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain("does not exist");
  });
});
