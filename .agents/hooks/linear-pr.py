#!/usr/bin/env python3
"""Preflight Team Nebula PR creation in Cursor, Codex, and Claude Code."""

import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


LINEAR_URL = "https://api.linear.app/graphql"
WORKSPACE = "teamnebulaai"
TEAMS = "ENG|RIV|NWC|TMN|TMNC|TMNS|TMNO|TMNM"
REPO = re.compile(r"([\w.-]+)/([\w.-]+)")
LINK = re.compile(rf"^ {{0,3}}(?:closes|fixes|resolves|refs|part of)[ \t]+((?:{TEAMS})-[1-9]\d*)\b", re.I | re.M)
SEPARATORS = ";|&()\n"
EXCLUDED = {"teamnebula-ai/rs21-jira-mirror", "teamnebula-ai/rs21-uat-skills"}
# Any GitHub "create pull request" tool, e.g. create_pull_request or Composio's GITHUB_CREATE_A_PULL_REQUEST.
PR_TOOL = re.compile(r"create_(?:a_)?pull_request$", re.I)
PAIR = "Run tmn-track to find or create the task's Linear issue, then add Refs ENG-123 or Closes ENG-123 on its own line in the PR body."


NOREPLY = re.compile(r"^(?:\d+\+)?([\w-]+)@users\.noreply\.github\.com$", re.I)


class LinearUnavailable(Exception):
    pass


class LinearNotConfigured(LinearUnavailable):
    """No Linear credential is set up at all, as opposed to one that failed."""


def load_config():
    """Optional linear-guard.json beside this script, written when a repo vendors the guard.

    only_github_logins: gate only these people; everyone else's sessions pass untouched.
    verify: "when-configured" still requires the ticket line but skips the live lookup on a
    machine with no Linear credential, so a repo's hook cannot lock anyone out.
    Without the file (a machine install) everyone is gated and the lookup is required.
    """
    try:
        config = json.loads(Path(__file__).with_name("linear-guard.json").read_text())
    except (OSError, ValueError):
        return {}
    return config if isinstance(config, dict) else {}


CONFIG = load_config()


def session_login(event, cwd):
    """The GitHub login running this session, lower-cased, or "" when it cannot be told."""
    explicit = os.environ.get("TMN_LINEAR_GUARD_LOGIN", "").strip()
    if explicit:
        return explicit.lower()
    try:
        git = subprocess.run(["git", "-C", str(cwd), "config", "user.email"], capture_output=True, text=True, timeout=3, check=False)
        emails = [git.stdout.strip() if git.returncode == 0 else "", str(event.get("user_email") or "")]
        for email in emails:
            match = NOREPLY.match(email)
            if match:
                return match.group(1).lower()
        gh = subprocess.run(["gh", "api", "user", "--jq", ".login"], capture_output=True, text=True, timeout=5, check=False)
        return gh.stdout.strip().lower() if gh.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def repository(cwd):
    result = subprocess.run(
        ["git", "-C", str(cwd), "remote", "get-url", "origin"],
        capture_output=True, text=True, timeout=3, check=False,
    )
    return result.stdout.strip() if result.returncode == 0 else ""


def in_scope(remote):
    remote = remote.strip()
    if "://" in remote:
        parsed = urlsplit(remote)
        # Hosted checkouts can include GitHub userinfo. Scope by host and path only.
        if parsed.scheme not in ("https", "http", "ssh") or parsed.hostname != "github.com":
            return False
        remote = parsed.path.strip("/")
    else:
        remote = re.sub(r"^(?:git@)?github\.com[:/]", "", remote, flags=re.I)
    match = REPO.fullmatch(remote)
    if not match:
        return False
    owner, name = (part.lower() for part in match.groups())
    return owner == "teamnebula-ai" and f"{owner}/{name.removesuffix('.git')}" not in EXCLUDED


def options(tokens, long_name, short_name):
    values = []
    for i, token in enumerate(tokens):
        if token in (long_name, short_name):
            values.append(tokens[i + 1] if i + 1 < len(tokens) else "")
        elif token.startswith(long_name + "="):
            values.append(token.split("=", 1)[1])
        elif token.startswith(short_name) and len(token) > len(short_name):
            values.append(token[len(short_name):].lstrip("="))
    return values


def body_file(cwd, name):
    if not name or name == "-":
        return ""
    path = cwd / Path(name).expanduser()
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            return ""
        with path.open(encoding="utf-8") as handle:
            return handle.read(65536)
    except (OSError, UnicodeError):
        return ""


def shell_prs(command, cwd):
    lexer = shlex.shlex(command, posix=True, punctuation_chars=SEPARATORS)
    lexer.whitespace = " \r\t"
    lexer.whitespace_split = True
    lexer.commenters = ""
    tokens = []
    # Keep quoted bodies intact and check each command in an ordinary shell chain.
    for token in [*lexer, ";"]:
        if token and not all(char in SEPARATORS for char in token):
            tokens.append(token)
            continue
        if not tokens:
            continue
        remote_env = os.environ.get("GH_REPO")
        while tokens and (tokens[0] in ("env", "command") or re.match(r"^\w+=", tokens[0])):
            prefix = tokens.pop(0)
            if prefix.startswith("GH_REPO="):
                remote_env = prefix.split("=", 1)[1]
        if tokens and tokens[0] == "cd" and len(tokens) == 2:
            cwd = cwd / Path(tokens[1]).expanduser()
        if tokens and Path(tokens[0]).name == "gh" and not {"--help", "-h"}.intersection(tokens):
            args = tokens[1:]
            if any(args[i:i + 2] == ["pr", "create"] for i in range(len(args))):
                override = options(args, "--repo", "-R")
                remote = override[-1] if override else remote_env or repository(cwd)
                if in_scope(remote):
                    bodies = options(args, "--body", "-b")
                    files = options(args, "--body-file", "-F")
                    if files and not bodies:
                        yield body_file(cwd, files[-1])
                    else:
                        yield bodies[-1] if bodies and not files else ""
        tokens = []


def substitution_body(command):
    """Text inside the one --body "$(...)" of a command that creates a single PR, else "".

    shlex cannot follow quotes nested inside $(...), so the body it extracts can be cut short.
    Only that substitution may stand in for the body: a ticket line anywhere else in the command
    (another file's heredoc, a later echo, a second PR) must not count.
    """
    starts = [m.end() for m in re.finditer(r"""(?:--body|-b)[ \t=]+["']?\$\(""", command)]
    if len(starts) != 1 or len(re.findall(r"\bpr[ \t]+create\b", command)) != 1:
        return ""
    depth = 1
    for index in range(starts[0], len(command)):
        depth += {"(": 1, ")": -1}.get(command[index], 0)
        if depth == 0:
            return command[starts[0]:index]
    return ""


def issue_keys(body):
    # Bodies built with printf "...\n..." or $'...\n...' reach us with literal \n escapes.
    body = body.replace("\\r\\n", "\n").replace("\\n", "\n")
    visible = re.sub(r"<!--.*?(?:-->|\Z)", "", body, flags=re.S)
    visible = re.sub(r"(?ms)^ {0,3}(`{3,}|~{3,}).*?^ {0,3}\1[^\n]*(?:\n|\Z)", "", visible)
    return list(dict.fromkeys(key.upper() for key in LINK.findall(visible)))


def verify_issues(keys):
    fields = "identifier archivedAt team { key } state { type }"
    # Only keys constructed by issue_keys enter this query.
    lookups = " ".join(f'i{i}: issue(id: "{key}") {{ {fields} }}' for i, key in enumerate(keys))
    payload = json.dumps({"query": "query { organization { urlKey } " + lookups + " }"})
    token = os.environ.get("TMN_LINEAR_API_KEY")
    use_network_secret = os.environ.get("TMN_LINEAR_NETWORK_SECRET") == "1"
    try:
        account = os.environ.get("TMN_LINEAR_ACCOUNT")
        local_account = Path.home() / ".local/lib/tmn-linear/account"
        if not (token or use_network_secret or account) and local_account.is_file():
            account = local_account.read_text().strip()
        if token or use_network_secret:
            request = Request(LINEAR_URL, data=payload.encode(), headers={
                "Content-Type": "application/json",
            })
            if token and not use_network_secret:
                request.add_unredirected_header("Authorization", token)
            with urlopen(request, timeout=8) as result:
                response = json.load(result)
        elif account:
            cli = shutil.which("composio") or str(Path.home() / ".composio/composio")
            result = subprocess.run(
                [cli, "proxy", LINEAR_URL, "--toolkit", "linear", "--account", account,
                 "-X", "POST", "-H", "Content-Type: application/json", "-d", payload],
                capture_output=True, text=True, timeout=10, check=True,
            )
            response = json.loads(result.stdout)
            nested = response.get("data")
            if isinstance(nested, dict) and ("data" in nested or "errors" in nested):
                response = nested
        else:
            raise LinearNotConfigured
        if response.get("errors"):
            if all(error.get("message") == "Entity not found: Issue" for error in response["errors"]):
                return False
            raise LinearUnavailable
        data = response.get("data") or {}
        if (data.get("organization") or {}).get("urlKey") != WORKSPACE:
            raise LinearUnavailable
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise LinearUnavailable from error
    for i, key in enumerate(keys):
        issue = data.get(f"i{i}") or {}
        if (issue.get("identifier") != key or issue.get("archivedAt")
                or (issue.get("team") or {}).get("key") != key.split("-")[0]
                or (issue.get("state") or {}).get("type") in (None, "canceled", "duplicate", "completed")):
            return False
    return True


def check(event):
    tool = str(event.get("tool_name", ""))
    fields = event.get("tool_input") or {}
    if isinstance(fields, str):
        fields = json.loads(fields)
    if PR_TOOL.search(tool):
        owner = fields.get("owner") or fields.get("org") or ""
        name = fields.get("repo") or fields.get("repo_name") or ""
        bodies = [fields.get("body") or ""] if in_scope(f"{owner}/{name}") else []
        raw = ""
    else:
        command = fields.get("command") or event.get("command") or ""
        if isinstance(command, list):
            # Codex can send argv, e.g. ["bash", "-lc", "<script>"]: check the script itself.
            words = [str(word) for word in command]
            shell_c = len(words) >= 3 and Path(words[0]).name in ("bash", "sh", "zsh") and words[-2] in ("-c", "-lc")
            command = words[-1] if shell_c else shlex.join(words)
        # Codex sends workdir; Grok can give the shell call its own cwd in tool_input.
        cwd = Path(fields.get("workdir") or fields.get("cwd") or event.get("cwd") or os.getcwd())
        if "gh" not in command or "create" not in command:
            return None
        bodies = shell_prs(command, cwd)
        raw = substitution_body(command)
    only = {str(login).lower() for login in CONFIG.get("only_github_logins") or []}
    asked = False
    for body in bodies:
        # Work out who is running only once a Team Nebula PR is really being opened.
        if only and not asked:
            asked = True
            login = session_login(event, Path(fields.get("workdir") or fields.get("cwd") or event.get("cwd") or os.getcwd()))
            if login and login not in only:
                return None
        keys = issue_keys(body) or issue_keys(raw)
        if not keys:
            return PAIR
        if len(keys) > 8:
            return "Use the relevant Linear issue links only. " + PAIR
        try:
            if not verify_issues(keys):
                return "Could not verify an active Team Nebula Linear issue for each link. " + PAIR
        except LinearNotConfigured:
            if CONFIG.get("verify") == "when-configured":
                continue
            return "Team Nebula Linear verification is unavailable. Check the configured Linear connection and retry."
        except LinearUnavailable:
            return "Team Nebula Linear verification is unavailable. Check the configured Linear connection and retry."
    return None


def main():
    host = sys.argv[1]
    try:
        reason = check(json.load(sys.stdin))
    except (OSError, ValueError, subprocess.SubprocessError):
        reason = "Linear PR preflight could not read the command or repository. Use a direct PR tool call with an explicit body."
    if host == "cursor":
        output = {"permission": "allow"} if reason is None else {
            "permission": "deny", "user_message": reason, "agent_message": reason,
        }
        print(json.dumps(output))
    elif reason:
        print(reason, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
