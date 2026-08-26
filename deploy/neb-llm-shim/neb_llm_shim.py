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
    POST /llm/generate   {system, prompt, model?, maxTokens} -> {text, via}
    GET  /health         -> {status, primary_ok, fallback_present}

    `via` is additive: HyperCrawl reads only `.text`, but without it a silent
    failover is invisible until the fallback ALSO breaks -- which is exactly how
    the previous outage went unnoticed for five days.

SCOPE -- read this before pointing bulk work at it
    One CLI process is spawned per request. That is appropriate for the agent
    tier (a few calls per page, seconds of latency, bounded by maxSlotSeconds).
    It is NOT appropriate for bulk classification of tens of thousands of rows:
    spawn overhead dominates and a single OAuth session serialises hard. Use a
    batch API for that workload.
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = logging.getLogger("neb-llm-shim")

HOST = os.environ.get("NEB_LLM_SHIM_HOST", "127.0.0.1")
PORT = int(os.environ.get("NEB_LLM_SHIM_PORT", "8646"))
TOKEN = os.environ.get("NEB_LLM_SHIM_TOKEN", "")

HERMES_PY = os.environ.get("NEB_LLM_HERMES_PY", "")
HERMES_MODEL = os.environ.get("NEB_LLM_HERMES_MODEL", "")
CLAUDE_BIN = os.environ.get("NEB_LLM_CLAUDE_BIN", shutil.which("claude") or "")
CLAUDE_MODEL = os.environ.get("NEB_LLM_CLAUDE_MODEL", "claude-sonnet-5")

TIMEOUT_S = int(os.environ.get("NEB_LLM_TIMEOUT_S", "120"))
# One Codex OAuth session serialises upstream; unbounded threads would just
# convert concurrency into rate-limit errors. Bound it here instead.
MAX_INFLIGHT = int(os.environ.get("NEB_LLM_MAX_INFLIGHT", "2"))
# argv-passed prompts are bounded by ARG_MAX and visible in `ps`. Page text is
# not secret, but an oversized prompt must fail loudly rather than be truncated
# into a subtly wrong answer.
MAX_PROMPT_CHARS = int(os.environ.get("NEB_LLM_MAX_PROMPT_CHARS", "200000"))

_slots = threading.Semaphore(MAX_INFLIGHT)


class UpstreamError(RuntimeError):
    pass


def _run(argv: list[str], timeout: int) -> str:
    proc = subprocess.run(
        argv, capture_output=True, text=True, timeout=timeout,
        # Never inherit this process's stdin: a CLI that decides to prompt would
        # otherwise hang until the timeout instead of failing immediately.
        stdin=subprocess.DEVNULL,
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


def call_hermes(system: str, prompt: str, model: str | None) -> str:
    if not HERMES_PY:
        raise UpstreamError("NEB_LLM_HERMES_PY unset")
    argv = [HERMES_PY, "-m", "hermes_cli.main", "-z", _compose(system, prompt), "--cli"]
    chosen = model or HERMES_MODEL
    if chosen:
        argv += ["-m", chosen]
    return _run(argv, TIMEOUT_S)


def call_claude(system: str, prompt: str) -> str:
    """Claude has a real system channel, so use it rather than _compose().

    Passing the system text as --system-prompt keeps the role boundary the model
    actually trusts. Folding it into -p instead produces a refusal, because an
    inline "[SYSTEM INSTRUCTIONS]" block in a user turn is the exact shape of a
    prompt-injection attempt.
    """
    if not CLAUDE_BIN:
        raise UpstreamError("claude CLI not installed")
    argv = [CLAUDE_BIN, "-p", prompt, "--model", CLAUDE_MODEL]
    system = (system or "").strip()
    if system:
        argv += ["--system-prompt", system]
    return _run(argv, TIMEOUT_S)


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
        if not TOKEN:
            return True  # unset = open; only ever bound to loopback
        header = self.headers.get("authorization", "")
        if not header.startswith("Bearer "):
            return False
        # constant-time: a length/prefix-leaking compare on a bearer token is a
        # free oracle for anyone who can reach the port.
        return hmac.compare_digest(header[7:], TOKEN)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") != "/health":
            self._json(404, {"error": "not found"})
            return
        self._json(200, {
            "status": "ok",
            "primary": "hermes-codex" if HERMES_PY else "unconfigured",
            "fallback": "claude" if CLAUDE_BIN else "absent",
        })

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
        if not prompt:
            self._json(400, {"error": "prompt required"})
            return
        if len(system) + len(prompt) > MAX_PROMPT_CHARS:
            self._json(413, {"error": "prompt too large"})
            return

        acquired = _slots.acquire(timeout=TIMEOUT_S)
        if not acquired:
            self._json(503, {"error": "busy"})
            return
        try:
            try:
                text = call_hermes(system, prompt, model)
                self._json(200, {"text": text, "via": "hermes-codex"})
                return
            except Exception as primary_err:
                LOG.warning("primary (hermes/codex) failed: %s", primary_err)
                try:
                    text = call_claude(system, prompt)
                    LOG.warning("served via FALLBACK (claude)")
                    self._json(200, {"text": text, "via": "claude-fallback"})
                    return
                except Exception as fb_err:
                    # Report the PRIMARY error: both-down is the realistic
                    # misconfiguration and the primary names the backend the
                    # operator actually intended to use.
                    LOG.error("both upstreams failed; primary=%s fallback=%s",
                              primary_err, fb_err)
                    self._json(502, {"error": f"primary failed: {primary_err}"})
                    return
        finally:
            _slots.release()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if not TOKEN:
        LOG.warning("NEB_LLM_SHIM_TOKEN unset — auth disabled (loopback only)")
    LOG.info("listening on %s:%s primary=%s fallback=%s",
             HOST, PORT, bool(HERMES_PY), bool(CLAUDE_BIN))
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
