import json
from pathlib import Path
import subprocess
import unittest


HERE = Path(__file__).resolve().parent
VALIDATOR = HERE.parent / "contract_probe_egress.py"
FIXTURES = HERE / "fixtures"


class ContractProbeEgressTest(unittest.TestCase):
    def run_validator(
        self, fixture: str, direct_ip: str
    ) -> subprocess.CompletedProcess[str]:
        crawl = (FIXTURES / fixture).read_text()
        direct = json.dumps({"ip": direct_ip})
        return subprocess.run(
            ["python3", str(VALIDATOR), crawl, direct],
            capture_output=True,
            check=False,
            text=True,
        )

    def test_markdown_json_with_ipv4(self) -> None:
        result = self.run_validator("markdown-ipv4.json", "192.0.2.10")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_html_pre_with_ipv6(self) -> None:
        result = self.run_validator("html-pre-ipv6.json", "2001:db8::10")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_malformed_crawl_response(self) -> None:
        result = self.run_validator("malformed.json", "192.0.2.10")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("crawl response did not contain an egress IP", result.stderr)

    def test_proxy_bypass(self) -> None:
        result = self.run_validator("markdown-ipv4.json", "198.51.100.24")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("proxy_bypass", result.stderr)


if __name__ == "__main__":
    unittest.main()
