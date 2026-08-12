"""Tests for the ported email helpers.

These arrived without tests, and they are exactly the kind of logic that
regresses silently: loosen one filter and the output quietly fills with sprite
filenames that nobody notices until a send bounces.
"""
from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from services.email_utils import (  # noqa: E402
    RateLimiter, extract_emails, looks_like_email, merge_emails,
)


class Item:
    def __init__(self, emails):
        self.content = {"emails": emails}


# -- looks_like_email -------------------------------------------------------

def test_accepts_a_plain_address():
    assert looks_like_email("ada@example.io")


def test_rejects_retina_asset_filenames():
    """The reason this function exists: logo@2x.png matches a naive email regex."""
    assert not looks_like_email("logo@2x.png")
    assert not looks_like_email("icon@3x.webp")


def test_rejects_asset_extensions():
    for asset in ("sprite@1x.svg", "bundle@2x.js", "font@2x.woff2"):
        assert not looks_like_email(asset), asset


def test_rejects_noreply_localparts():
    assert not looks_like_email("noreply@realcompany.com")
    assert not looks_like_email("do-not-reply@realcompany.com")


def test_rejects_rfc2606_example_domains():
    assert not looks_like_email("someone@example.com")
    assert not looks_like_email("someone@sub.example.org")


def test_rejects_malformed():
    for bad in ("", "no-at-sign", "two@@ats.com", "a@b..com", "a@-bad.com"):
        assert not looks_like_email(bad), bad


# -- extract_emails ---------------------------------------------------------

def test_extract_is_deduped_and_order_stable():
    """Stable order means an unchanged page produces an identical file."""
    text = "b@x.io then a@x.io then B@X.IO again"
    assert extract_emails(text) == ["b@x.io", "a@x.io"]


def test_extract_filters_assets_out_of_real_page_text():
    text = 'contact ada@x.io <img src="logo@2x.png"> noreply@x.io'
    assert extract_emails(text) == ["ada@x.io"]


def test_extract_handles_empty():
    assert extract_emails("") == []
    assert extract_emails(None) == []


# -- merge_emails -----------------------------------------------------------

def test_merge_dedupes_across_items_preserving_order():
    items = [Item(["b@x.io", "a@x.io"]), Item(["A@X.IO", "c@x.io"])]
    assert merge_emails(items) == ["b@x.io", "a@x.io", "c@x.io"]


def test_merge_tolerates_items_without_emails():
    assert merge_emails([Item([]), Item(["a@x.io"])]) == ["a@x.io"]


# -- RateLimiter ------------------------------------------------------------

def test_first_call_does_not_sleep():
    slept = []
    RateLimiter(1.0, sleep=slept.append).throttle(now=lambda: 100.0)
    assert slept == []


def test_sleeps_only_the_remaining_gap():
    """A slow page that already covered the interval must cost nothing extra."""
    slept, clock = [], iter([100.0, 100.4, 100.4])
    rl = RateLimiter(1.0, sleep=slept.append)
    rl.throttle(now=lambda: next(clock))       # first call, no sleep
    rl.throttle(now=lambda: next(clock))       # 0.4s elapsed -> sleep 0.6s
    assert slept and abs(slept[0] - 0.6) < 1e-9


def test_no_sleep_when_interval_already_elapsed():
    slept, clock = [], iter([100.0, 105.0])
    rl = RateLimiter(1.0, sleep=slept.append)
    rl.throttle(now=lambda: next(clock))
    rl.throttle(now=lambda: next(clock))
    assert slept == []
