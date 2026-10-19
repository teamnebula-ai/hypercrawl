#!/usr/bin/env python3
"""Validate that a crawl receipt used proxy egress."""

import html
import ipaddress
import json
import re
import sys
import urllib.request
from typing import Optional


def egress_ip(crawl_body: str) -> str:
    try:
        crawl = json.loads(crawl_body)
        content = crawl.get("markdown") or crawl.get("html")
        if isinstance(content, str) and "<pre" in content:
            match = re.search(r"<pre(?:\s[^>]*)?>(.*?)</pre>", content, re.DOTALL)
            if not match:
                raise ValueError("missing ipify pre element")
            content = html.unescape(match.group(1))
        return str(ipaddress.ip_address(json.loads(content)["ip"]))
    except (AttributeError, KeyError, TypeError, ValueError, json.JSONDecodeError):
        raise SystemExit("crawl response did not contain an egress IP") from None


def direct_ip(body: Optional[str] = None) -> str:
    try:
        if body is not None:
            payload = json.loads(body)
        else:
            with urllib.request.urlopen(
                "https://api.ipify.org?format=json", timeout=15
            ) as response:
                payload = json.load(response)
        return str(ipaddress.ip_address(payload["ip"]))
    except (KeyError, TypeError, ValueError, json.JSONDecodeError):
        raise SystemExit("direct egress response did not contain an IP") from None


def main() -> None:
    # The optional direct response makes the validator deterministic in tests.
    proxy = egress_ip(sys.argv[1])
    direct = direct_ip(sys.argv[2] if len(sys.argv) > 2 else None)
    if direct == proxy:
        raise SystemExit("proxy_bypass: crawl egress matched direct egress")


if __name__ == "__main__":
    main()
