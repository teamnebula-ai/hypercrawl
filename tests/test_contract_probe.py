import json
import subprocess
import sys
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[1] / "deploy/gcp/extract-egress-ip.py"


def extract(response):
    return subprocess.run(
        [sys.executable, str(SCRIPT), json.dumps(response)],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class ContractProbeEgressIpTest(unittest.TestCase):
    def test_extracts_ip_from_markdown_json_crawl(self):
        response = {
            "url": "https://api.ipify.org?format=json",
            "markdown": '{"ip":"154.6.38.34"}',
        }
        self.assertEqual(extract(response), "154.6.38.34")

    def test_extracts_ip_from_structured_crawl(self):
        self.assertEqual(extract({"data": {"ip": "2001:db8::1"}}), "2001:db8::1")

    def test_rejects_response_without_ip(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), json.dumps({"markdown": "blocked"})],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not contain an egress IP", result.stderr)

    def test_rejects_unrelated_nested_ip(self):
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                json.dumps({"metadata": {"ip": "192.0.2.1"}, "markdown": "blocked"}),
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0)

    def test_rejects_nested_ip_in_markdown_payload(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), json.dumps({"markdown": '{"metadata":{"ip":"192.0.2.1"}}'})],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0)
