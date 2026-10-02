#!/usr/bin/env python3
"""Extract the ipify address from a supported crawl response shape."""

from __future__ import annotations

import ipaddress
import json
import sys
from typing import Any


def _valid_ip(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        return None


def _extract_ip(crawl: Any) -> str | None:
    if not isinstance(crawl, dict):
        return None

    data = crawl.get("data")
    if isinstance(data, dict):
        candidate = _valid_ip(data.get("ip"))
        if candidate:
            return candidate

    markdown = crawl.get("markdown")
    if isinstance(markdown, str):
        try:
            payload = json.loads(markdown)
        except json.JSONDecodeError:
            return None
        if isinstance(payload, dict):
            return _valid_ip(payload.get("ip"))
    return None


def main() -> None:
    crawl = json.loads(sys.argv[1])
    ip = _extract_ip(crawl)
    if not ip:
        raise SystemExit("crawl response did not contain an egress IP")
    print(ip)


if __name__ == "__main__":
    main()
