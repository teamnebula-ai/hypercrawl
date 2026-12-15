"""Project the private upstream's Git changes onto isolated review branches.

Never check out an incoming tree, execute its files or send data back upstream.
Use GitHub's signed commit API with a compare-and-set on the exact previous head.
"""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys

DEST = "teamnebula-ai/hypercrawl"
SOURCE = "ajsai47/hypercrawl-10x"
IMPORTED = "9d540bedbe4c0c1d15965b8760612eb7dde7a123"
SHA = r"[0-9a-f]{40}"


def git(*args):
    return subprocess.check_output(["git", *args]).decode().strip()


def message(branch, source):
    return f"Sync {SOURCE} into {branch} at {source}"


def publish(branch, parent, source, changes, new):
    if new:
        subprocess.run(["gh", "api", "--silent", f"repos/{DEST}/git/refs",
                        "-f", f"ref=refs/heads/{branch}", "-f", f"sha={parent}"], check=True)
    payload = {
        "query": """mutation($input: CreateCommitOnBranchInput!) {
            createCommitOnBranch(input: $input) { commit { oid } }
        }""",
        "variables": {"input": {
            "branch": {"repositoryNameWithOwner": DEST, "branchName": branch},
            "expectedHeadOid": parent,
            "message": {"headline": message(branch, source)},
            "fileChanges": changes,
        }},
    }
    result = subprocess.check_output(["gh", "api", "graphql", "--input", "-"],
                                     input=json.dumps(payload).encode())
    print(branch, json.loads(result)["data"]["createCommitOnBranch"]["commit"]["oid"])


def file_changes(parent, tree):
    changes = {"additions": [], "deletions": []}
    raw = subprocess.check_output(["git", "diff-tree", "-r", "-z", "--no-renames",
                                   "--no-abbrev", parent, tree])
    fields = iter(raw.rstrip(b"\0").split(b"\0") if raw else [])
    for row in fields:
        old, new, _, blob, status = row.decode().lstrip(":").split()
        path = next(fields).decode()
        # GitHub's file API cannot faithfully reproduce mode changes or symlinks.
        if (path.split("/")[0].lower() in {".github", ".gitmodules", ".gitattributes",
                                          ".agents", ".claude", ".codex", ".cursor"}
                or any(p.lower() in {".git", ".private", ".env"} for p in path.split("/"))
                or any(ord(c) < 32 for c in path)
                or {old, new} - {"000000", "100644"}):
            raise RuntimeError("Restricted path or file mode requires manual review")
        if status == "D":
            changes["deletions"].append({"path": path})
        else:
            data = subprocess.check_output(["git", "cat-file", "blob", blob])
            changes["additions"].append({"path": path, "contents": base64.b64encode(data).decode()})
    return changes


def forward(label, base, source):
    if not re.fullmatch(r"main|pr-[1-9][0-9]*", label) or not all(
            re.fullmatch(SHA, oid) for oid in (base, source)):
        raise ValueError("Invalid upstream ref")
    branch = "upstream/10x/" + label
    ref = "refs/remotes/origin/" + branch
    target = git("rev-parse", "refs/remotes/origin/main")
    old = git("for-each-ref", "--format=%(objectname)", ref)
    parent = old or target
    if old and old != target:
        previous = git("log", "-1", "--format=%B", old)
        if not re.fullmatch(re.escape(message(branch, "")) + SHA, previous):
            raise RuntimeError("Destination was edited outside this sync")
        if previous == message(branch, source):
            return
        # Recompute from the same private base even after an upstream force push.
        target = git("merge-base", old, target)
    # Git 2.39 (Debian Bookworm CI) has merge-tree but lacks --merge-base.
    # An unreferenced commit with the private tree and one parent gives Git
    # exactly the source base. Only the resulting file delta can be published.
    git("merge-base", "--is-ancestor", base, source)
    projection = git("-c", "user.name=Upstream preview", "-c", "user.email=preview@example.invalid",
                     "commit-tree", target + "^{tree}", "-p", base, "-m", "Temporary comparison")
    merged = subprocess.run(["git", "merge-tree", "--write-tree", projection, source],
                            capture_output=True, text=True)
    if merged.returncode not in (0, 1):
        raise RuntimeError(f"git merge-tree failed with exit code {merged.returncode}")
    if merged.returncode:
        raise RuntimeError("Upstream merge needs manual resolution")
    tree = merged.stdout.splitlines()[0]
    if tree == git("rev-parse", parent + "^{tree}"):
        return
    changes = file_changes(parent, tree)
    publish(branch, parent, source, changes, not old)


def main():
    if (os.environ.get("GITHUB_REPOSITORY") != DEST or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or os.environ.get("GITHUB_REPOSITORY_ID") != "1251148293"):
        raise RuntimeError("Run only from Team Nebula HyperCrawl main")
    upstream = git("rev-parse", "refs/remotes/upstream/main")
    git("merge-base", "--is-ancestor", IMPORTED, upstream)
    refs = [("main", IMPORTED, upstream)]
    for pr in json.loads(Path(sys.argv[1]).read_text()):
        number, head = pr["number"], pr["head"]
        if type(number) is not int or number < 1 or not re.fullmatch(SHA, head):
            raise ValueError("Invalid pull request")
        if git("rev-parse", f"refs/remotes/upstream/pr/{number}") != head:
            raise RuntimeError("PR changed during fetch, retry on the next run")
        refs.append((f"pr-{number}", git("merge-base", upstream, head), head))
    failed = False
    for label, base, head in refs:
        try:
            forward(label, base, head)
        except (RuntimeError, subprocess.CalledProcessError) as error:
            print(f"::error::Sync failed for {label} ({head}): {error}")
            failed = True
    if failed:
        raise SystemExit(1)
    print(f"Checked upstream main {upstream} and {len(refs) - 1} open PRs.")


if __name__ == "__main__":
    main()
