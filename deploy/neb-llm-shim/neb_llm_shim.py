#!/usr/bin/env python3
"""
neb-llm-shim — serves HyperCrawl's /llm/generate contract from TMN's Hermes.

WHY THIS EXISTS
    HyperCrawl's DOM-agent tier POSTs {system, prompt, model?, maxTokens} to
    ${HERMES_LLM_URL}/llm/generate and reads {"text": "..."} back. Hermes itself
    registers no HTTP LLM route, and `hermes proxy` only fronts the `nous` and
    `xai` upstreams -- NOT `openai-codex`, which is the provider TMN's box is
    actually logged into. So the Codex session cannot be proxied; it has to be
    driven through the CLI's one-shot `-z` mode. This process is that adapter.

    The endpoint it replaces died with neb-brain-hostinger (decommissioned
    2026-08-21). Nothing implementing it survived on that host, so this is a
    reimplementation against the contract in hypercrawl's model-hermes.ts, not a
    port.

SHAPE
    POST /llm/generate   {system, prompt, model?, maxTokens, imageB64?} -> {text, via}
    GET  /health         -> {status, primary, fallback, next}

    CHAINING (the point of this design): when NEB_LLM_NEXT_URL is set and both
    local legs fail, the request is FORWARDED verbatim to the next shim in the
    chain, and `via` comes back prefixed "next:" plus whatever leg served it
    downstream. The chain lives HERE, once — every consumer that POSTs to one
    URL inherits the whole ladder, instead of each client rebuilding failover.
    A forwarded request carries `x-neb-llm-forwarded: 1`, and a shim that
    receives that header never forwards again — one hop max, so a misconfigured
    NEXT_URL cannot create a cycle.

    `imageB64` (optional, base64 PNG, <= ~8MB decoded) makes this a VISION call:
    the image is written to a fresh temp dir and the Claude leg reads it via the
    CLI's Read tool, scoped to that one directory. Both local legs are Claude, so
    either can serve it — `via` still reports honestly which leg did.

    `via` is additive: HyperCrawl reads only `.text`, but without it a silent
    failover is invisible until the fallback ALSO breaks -- which is exactly how
    the previous outage went unnoticed for five days.

SCOPE -- read this before pointing bulk work at it
    One CLI process is spawned per request. That is appropriate for the agent
    tier (a few calls per page, seconds of latency, bounded by maxSlotSeconds).
    It is NOT appropriate for bulk classification of tens of thousands of rows:
    spawn overhead dominates and a single OAuth session serialises hard. Use a
    batch API for that workload. Cursor mode (`NEB_LLM_BACKEND=cursor`) runs
    one `agent -p --mode ask` process per request with the CLI login on this
    machine, returns `via=cursor`, and leaves a failure as HTTP 502. Claude
    and Codex stay off that request.
"""
from __future__ import annotations

import base64
import binascii
import hmac
import ipaddress
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request

from codex_backend import generate as call_codex, validate as validate_codex
from cursor_backend import generate as call_cursor, validate as validate_cursor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = logging.getLogger("neb-llm-shim")

HOST = os.environ.get("NEB_LLM_SHIM_HOST", "127.0.0.1")
PORT = int(os.environ.get("NEB_LLM_SHIM_PORT", "8646"))
TOKEN = os.environ.get("NEB_LLM_SHIM_TOKEN", "")
BACKEND = os.environ.get("NEB_LLM_BACKEND", "claude")

HERMES_PY = os.environ.get("NEB_LLM_HERMES_PY", "")
HERMES_MODEL = os.environ.get("NEB_LLM_HERMES_MODEL", "")
CLAUDE_BIN = os.environ.get("NEB_LLM_CLAUDE_BIN", shutil.which("claude") or "")
CLAUDE_MODEL = os.environ.get("NEB_LLM_CLAUDE_MODEL", "claude-sonnet-5")
# Two Claude legs, two DIFFERENT Anthropic orgs (2026-08-27). Identified via
# the anthropic-organization-id response header; setup-token credentials carry
# no user:profile scope, so oauthAccount is never populated.
CLAUDE_TOKEN_PRIMARY = os.environ.get("CLAUDE_CODE_OAUTH_TOKEN", "")
CLAUDE_TOKEN_BACKUP = os.environ.get("NEB_LLM_CLAUDE_TOKEN_BACKUP", "")

NEXT_URL = os.environ.get("NEB_LLM_NEXT_URL", "").rstrip("/")
NEXT_TOKEN = os.environ.get("NEB_LLM_NEXT_TOKEN", "")

TIMEOUT_S = int(os.environ.get("NEB_LLM_TIMEOUT_S", "120"))
# One Codex OAuth session serialises upstream; unbounded threads would just
# convert concurrency into rate-limit errors. Bound it here instead.
MAX_INFLIGHT = int(os.environ.get("NEB_LLM_MAX_INFLIGHT", "2"))
# Request-body ceiling. The Claude legs take the prompt on stdin (no argv
# limit); the hermes leg still passes it on argv, which Linux caps at 128 KiB
# per element. Page text is not secret, but an oversized prompt must fail
# loudly (413) rather than be truncated into a subtly wrong answer.
MAX_PROMPT_CHARS = int(os.environ.get("NEB_LLM_MAX_PROMPT_CHARS", "200000"))

_slots = threading.Semaphore(MAX_INFLIGHT)
# Direct remote jobs and Google-authenticated jobs share the background pool.
# Static-bearer requests through the loopback proxy can use the reserved slot.
# At capacity 1 there is no room to reserve a separate worker.
_background_slots = threading.Semaphore(max(1, MAX_INFLIGHT - 1))


class UpstreamError(RuntimeError):
    pass


MAX_IMAGE_BYTES = 8 * 1024 * 1024


def _run(argv: list[str], timeout: int, cwd: str | None = None,
         env_override: dict[str, str] | None = None,
         input_text: str | None = None) -> str:
    run_env = None
    if env_override:
        run_env = dict(os.environ)
        run_env.update(env_override)
    # `input_text` is delivered on the child's stdin. Otherwise never inherit this
    # process's stdin: a CLI that decides to prompt would otherwise hang until
    # the timeout instead of failing immediately.
    stdin_opts = ({"input": input_text} if input_text is not None
                  else {"stdin": subprocess.DEVNULL})
    proc = subprocess.run(
        argv, capture_output=True, text=True, timeout=timeout, cwd=cwd, env=run_env,
        **stdin_opts,
    )
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-400:]
        raise UpstreamError(f"exit {proc.returncode}: {tail}")
    out = (proc.stdout or "").strip()
    if not out:
        raise UpstreamError("empty output")
    return out


def _compose(system: str, prompt: str) -> str:
    """Fold system into the prompt. ONLY for backends with no system channel.

    Hermes `-z` takes one positional prompt, so there is nowhere else to put it.

    Do NOT reuse this for a backend that has a real system parameter. A labelled
    instruction block inside a user turn is indistinguishable from a prompt
    injection, and a well-behaved model SHOULD refuse it -- Claude did exactly
    that in the first failover drill, returning a refusal instead of the
    requested output. Backends with a system channel must use it (see
    call_claude's --system-prompt).
    """
    system = (system or "").strip()
    if not system:
        return prompt
    return f"[SYSTEM INSTRUCTIONS]\n{system}\n\n[CONVERSATION]\n{prompt}"


def call_hermes(system: str, prompt: str, model: str | None, image_path: str | None = None) -> str:
    if image_path:
        # Hermes -z is text-only. Raising (rather than silently dropping the
        # image) routes vision calls to the Claude leg while keeping `via`
        # honest about which backend actually served.
        raise UpstreamError("primary is text-only; image requests go to the Claude leg")
    if not HERMES_PY:
        raise UpstreamError("NEB_LLM_HERMES_PY unset")
    argv = [HERMES_PY, "-m", "hermes_cli.main", "-z", _compose(system, prompt), "--cli"]
    chosen = model or HERMES_MODEL
    if chosen:
        argv += ["-m", chosen]
    return _run(argv, TIMEOUT_S)


def call_claude(system: str, prompt: str, image_path: str | None = None,
                token: str = "") -> str:
    """Claude has a real system channel, so use it rather than _compose().

    Passing the system text as --system-prompt keeps the role boundary the model
    actually trusts. Folding it into -p instead produces a refusal, because an
    inline "[SYSTEM INSTRUCTIONS]" block in a user turn is the exact shape of a
    prompt-injection attempt.
    """
    if not CLAUDE_BIN:
        raise UpstreamError("claude CLI not installed")
    if not token:
        # Fail LOUD rather than silently falling through to whatever token
        # happens to be in the ambient environment: a leg that quietly bills
        # the wrong account is the exact failure this split exists to prevent.
        raise UpstreamError("no OAuth token configured for this Claude leg")
    # The PROMPT GOES ON STDIN, never argv. Linux caps one argv element at
    # 128 KiB; a two-hour meeting transcript is ~100 KB before its writing spec,
    # and on 2026-09-03 the recap path died here with `[Errno 7] Argument list
    # too long` on prompts between that ceiling and MAX_PROMPT_CHARS. `claude -p`
    # with no positional prompt reads the prompt from stdin (verified on the box
    # with a 140K-char prompt). The system prompt stays on argv: it is short.
    argv = [CLAUDE_BIN, "-p", "--model", CLAUDE_MODEL]
    system = (system or "").strip()
    if system:
        argv += ["--system-prompt", system]
    cwd = None
    if image_path:
        # A bare "Read" allow is NOT scoped by cwd — the model could read any
        # host path an injected screenshot names and leak it via the reply.
        # The path-scoped rule makes the permission engine deny reads outside
        # the image's temp dir (verified: outside read => DENIED).
        img_dir = os.path.dirname(image_path)
        argv += ["--allowed-tools", "Read(%s/**)" % img_dir]
        cwd = img_dir
    return _run(argv, TIMEOUT_S, cwd=cwd,
                env_override={"CLAUDE_CODE_OAUTH_TOKEN": token},
                input_text=prompt)


def call_next(body: dict) -> tuple[str, str]:
    """Forward the request to the next shim; returns (text, downstream_via)."""
    if not NEXT_URL:
        raise UpstreamError("no next shim configured")
    import urllib.request
    req = urllib.request.Request(
        f"{NEXT_URL}/llm/generate",
        data=json.dumps(body).encode(),
        headers={
            "content-type": "application/json",
            "x-neb-llm-forwarded": "1",
            **({"authorization": f"Bearer {NEXT_TOKEN}"} if NEXT_TOKEN else {}),
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as res:
            payload = json.loads(res.read().decode())
    except Exception as e:  # URLError, timeout, JSON — all one outcome here
        raise UpstreamError(f"next shim: {e}") from e
    text = payload.get("text")
    if not isinstance(text, str) or not text:
        raise UpstreamError(f"next shim: no text ({str(payload)[:200]})")
    return text, str(payload.get("via") or "unknown")


def _health_payload() -> dict:
    """Leg status for GET /health, keyed off the config each leg really needs.

    Both local legs are `claude -p` runs, so a leg is live exactly when the CLI is
    installed and that leg has its token. HERMES_PY plays no part: the Codex leg
    is no longer called, and keying `primary` off it reported "unconfigured"
    while claude-admin was serving.
    """
    if BACKEND == "codex":
        return {"status": "ok", "primary": "codex", "fallback": "absent", "next": "none"}
    if BACKEND == "cursor":
        return {"status": "ok", "primary": "cursor", "fallback": "absent", "next": "none"}
    return {
        "status": "ok",
        "primary": "claude-admin" if CLAUDE_BIN and CLAUDE_TOKEN_PRIMARY else "unconfigured",
        "fallback": "claude-backup" if CLAUDE_BIN and CLAUDE_TOKEN_BACKUP else "absent",
        "next": NEXT_URL or "none",
    }


def _google_settings() -> tuple[str, set[str]]:
    audience = os.environ.get("NEB_LLM_GOOGLE_AUDIENCE", "").strip()
    callers = {
        item.strip()
        for item in os.environ.get("NEB_LLM_GOOGLE_CALLER_SA", "").split(",")
        if item.strip()
    }
    return audience, callers


def _google_caller(token: str, audience: str, callers: set[str]) -> bool:
    """Accept a Google identity token for an allowlisted service account.

    The shim bearer stays the path for callers on this machine. Cloud Run
    has no copy of that bearer, so it mints an identity token instead.
    """
    if not audience or not callers:
        return False
    parts = token.split(".")
    if len(parts) != 3 or not all(parts):
        return False
    request = urllib.request.Request(
        "https://oauth2.googleapis.com/tokeninfo",
        data=json.dumps({"id_token": token}).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            claims = json.loads(response.read().decode() or "{}")
    except Exception:
        return False
    verified = claims.get("email_verified")
    return (
        (verified is True or verified == "true")
        and claims.get("aud") == audience
        and str(claims.get("email") or "") in callers
    )


class Handler(BaseHTTPRequestHandler):
    server_version = "neb-llm-shim/1.0"

    def log_message(self, fmt, *args):  # noqa: A003
        # Default handler logging writes the request line; keep it, but request
        # BODIES (page content, prompts) are never logged anywhere in this file.
        LOG.info("%s - %s", self.address_string(), fmt % args)

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authed(self) -> bool:
        self._google_authenticated = False
        audience, callers = _google_settings()
        if not TOKEN and not callers:
            return True  # unset = open; only ever bound to loopback
        header = self.headers.get("authorization", "")
        if not header.startswith("Bearer "):
            return False
        bearer = header[7:]
        # constant-time: a length/prefix-leaking compare on a bearer token is a
        # free oracle for anyone who can reach the port.
        if TOKEN and hmac.compare_digest(bearer, TOKEN):
            return True
        self._google_authenticated = _google_caller(bearer, audience, callers)
        return self._google_authenticated

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") != "/health":
            self._json(404, {"error": "not found"})
            return
        # /health is unauthenticated (monitors curl it without the bearer), so it
        # reports structure only: which legs are configured, never whose account
        # backs them. Each leg's status follows what do_POST actually calls.
        self._json(200, _health_payload())

    def do_POST(self) -> None:  # noqa: N802
        if self.path.rstrip("/") != "/llm/generate":
            self._json(404, {"error": "not found"})
            return
        if not self._authed():
            self._json(401, {"error": "unauthorized"})
            return
        try:
            n = int(self.headers.get("content-length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            self._json(400, {"error": "invalid json"})
            return

        system = str(body.get("system") or "")
        prompt = str(body.get("prompt") or "")
        model = body.get("model") or None
        image_b64 = body.get("imageB64") or None
        if not prompt:
            self._json(400, {"error": "prompt required"})
            return
        if len(system) + len(prompt) > MAX_PROMPT_CHARS:
            self._json(413, {"error": "prompt too large"})
            return
        image_bytes: bytes | None = None
        if image_b64 is not None:
            try:
                image_bytes = base64.b64decode(str(image_b64), validate=True)
            except (binascii.Error, ValueError):
                self._json(400, {"error": "imageB64 is not valid base64"})
                return
            if len(image_bytes) > MAX_IMAGE_BYTES:
                self._json(413, {"error": "image too large"})
                return

        deadline = time.monotonic() + TIMEOUT_S
        # Cloud Run jobs can also hold the shared bearer. The socket peer, not
        # X-Forwarded-For or another caller-supplied header, identifies that path.
        background_slot = BACKEND == "cursor" and (
            self._google_authenticated or
            not ipaddress.ip_address(self.client_address[0]).is_loopback
        )
        if background_slot and not _background_slots.acquire(timeout=TIMEOUT_S):
            self._json(503, {"error": "busy"})
            return
        acquired = _slots.acquire(timeout=max(0, deadline - time.monotonic()))
        if not acquired:
            if background_slot:
                _background_slots.release()
            self._json(503, {"error": "busy"})
            return
        image_dir: str | None = None
        image_path: str | None = None
        try:
            if image_bytes is not None:
                image_dir = tempfile.mkdtemp(prefix="neb-llm-img-")
                image_path = os.path.join(image_dir, "screenshot.png")
                with open(image_path, "wb") as f:
                    f.write(image_bytes)
            if BACKEND == "codex":
                try:
                    text = call_codex(system, prompt, image_path, TIMEOUT_S)
                    self._json(200, {"text": text, "via": "codex"})
                except Exception:
                    LOG.warning("native Codex request failed")
                    self._json(502, {"error": "Codex generation failed"})
                return
            if BACKEND == "cursor":
                try:
                    text = call_cursor(system, prompt, image_path, TIMEOUT_S)
                    self._json(200, {"text": text, "via": "cursor"})
                except Exception:
                    LOG.warning("Cursor request failed")
                    self._json(502, {"error": "Cursor generation failed"})
                return
            try:
                text = call_claude(system, prompt, image_path,
                                   token=CLAUDE_TOKEN_PRIMARY)
                self._json(200, {"text": text, "via": "claude-admin"})
                return
            except Exception as primary_err:
                if image_path is None:
                    LOG.warning("primary (claude/admin) failed: %s", primary_err)
                try:
                    text = call_claude(system, prompt, image_path,
                                       token=CLAUDE_TOKEN_BACKUP)
                    if image_path is None:
                        LOG.warning("served via FALLBACK (claude/backup)")
                    self._json(200, {"text": text, "via": "claude-backup"})
                    return
                except Exception as fb_err:
                    # Both LOCAL legs down. Forward down the chain if there is
                    # one and this request has not already been forwarded (one
                    # hop max — see header note in the module docstring).
                    if NEXT_URL and not self.headers.get("x-neb-llm-forwarded"):
                        try:
                            text, downstream_via = call_next(body)
                            LOG.warning("served via NEXT shim (%s)", downstream_via)
                            self._json(200, {"text": text, "via": f"next:{downstream_via}"})
                            return
                        except Exception as next_err:
                            LOG.error(
                                "all legs failed; primary=%s fallback=%s next=%s",
                                primary_err, fb_err, next_err,
                            )
                            self._json(502, {"error": f"primary failed: {primary_err}"})
                            return
                    # Report the PRIMARY error: both-down is the realistic
                    # misconfiguration and the primary names the backend the
                    # operator actually intended to use.
                    LOG.error("both upstreams failed; primary=%s fallback=%s",
                              primary_err, fb_err)
                    self._json(502, {"error": f"primary failed: {primary_err}"})
                    return
        finally:
            if image_dir:
                shutil.rmtree(image_dir, ignore_errors=True)
            _slots.release()
            if background_slot:
                _background_slots.release()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if BACKEND not in {"claude", "codex", "cursor"}:
        raise RuntimeError("NEB_LLM_BACKEND must be claude, codex, or cursor")
    if BACKEND == "codex":
        if not TOKEN:
            raise RuntimeError("Codex endpoint requires NEB_LLM_SHIM_TOKEN")
        validate_codex()
    if BACKEND == "cursor":
        if not TOKEN:
            raise RuntimeError("Cursor endpoint requires NEB_LLM_SHIM_TOKEN")
        validate_cursor()
    if not TOKEN:
        LOG.warning("NEB_LLM_SHIM_TOKEN unset — auth disabled (loopback only)")
    health = _health_payload()
    LOG.info("listening on %s:%s primary=%s fallback=%s next=%s",
             HOST, PORT, health["primary"], health["fallback"], health["next"])
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
