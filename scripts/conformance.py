"""Compare both SDKs to frozen external oracles and to each other."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def run(command: list[str]) -> dict:
    completed = subprocess.run(command, cwd=ROOT, check=True, capture_output=True, text=True)
    return json.loads(completed.stdout)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    fixtures = json.loads((ROOT / "tests/fixtures/conformance.v1.json").read_text())
    expected = {
        "routing": {case["name"]: ({"error": case["error"]} if "error" in case else {"ids": case["expected_ids"]}) for case in fixtures["routing"]},
        "costs": {case["name"]: case["expected"] for case in fixtures["costs"]},
        "http_errors": {str(case["status"]): {key: case[key] for key in ("code", "retryable", "request_may_have_executed")} for case in fixtures["http_errors"]},
        "responses": {case["name"]: ({"error": case["error"]} if "error" in case else case["expected"]) for case in fixtures["responses"]},
        "input_estimate": fixtures["input_estimate"]["expected"],
        "input_estimates": {case["name"]: case["expected"] for case in fixtures.get("input_estimates", [])},
        "invalid_requests": {case["name"]: "invalid_request" for case in fixtures.get("invalid_requests", [])},
    }
    outputs = {
        "Python": run([args.python, "scripts/conformance_py.py"]),
        "TypeScript": run([args.node, "scripts/conformance_ts.mjs"]),
    }
    failures = []
    for language, actual in outputs.items():
        for group, want in expected.items():
            got = actual.get(group)
            if got != want:
                if isinstance(want, dict):
                    for case, value in want.items():
                        if (got or {}).get(case) != value:
                            failures.append(f"{language} {group}/{case}: expected {value!r}, got {(got or {}).get(case)!r}")
                else:
                    failures.append(f"{language} {group}: expected {want!r}, got {got!r}")
    if outputs["Python"] != outputs["TypeScript"]:
        failures.append("The two SDKs disagree.")
    if failures:
        raise SystemExit("\n".join(failures))
    count = sum(len(value) if isinstance(value, dict) else 1 for value in expected.values())
    print(f"PASS: {count} shared cases match the frozen oracles in both SDKs")


if __name__ == "__main__":
    main()
