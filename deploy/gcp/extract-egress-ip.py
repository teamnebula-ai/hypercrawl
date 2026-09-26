#!/usr/bin/env python3
"""Extract the ipify address from any supported crawl response shape."""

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


def _find_ip(value: Any) -> str | None:
    if isinstance(value, dict):
        candidate = _valid_ip(value.get("ip"))
        if candidate:
            return candidate
        for child in value.values():
            found = _find_ip(child)
            if found:
                return found
    elif isinstance(value, list):
        for child in value:
            found = _find_ip(child)
            if found:
                return found
    elif isinstance(value, str):
        try:
            return _find_ip(json.loads(value))
        except (TypeError, json.JSONDecodeError):
            return None
    return None


def main() -> None:
    crawl = json.loads(sys.argv[1])
    ip = _find_ip(crawl)
    if not ip:
        raise SystemExit("crawl response did not contain an egress IP")
    print(ip)


if __name__ == "__main__":
    main()