"""Emit deterministic results for the language-independent contract oracles."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
if os.getenv("LLM_CORE_INSTALLED") != "1":
    sys.path.insert(0, str(ROOT / "packages/python/src"))

from llm_core import (estimate_cost, estimate_input_tokens, normalize_http_error,
                      parse_response, select_candidates)


def main() -> None:
    fixtures = json.loads((ROOT / "tests/fixtures/conformance.v1.json").read_text())
    models = {model["id"]: model for model in fixtures["models"]}
    result = {"routing": {}, "costs": {}, "http_errors": {}, "responses": {}, "invalid_requests": {}, "input_estimates": {}}
    for case in fixtures["routing"]:
        request = {**fixtures["base_request"], **case.get("request_overrides", {})}
        policy = {**fixtures["policy"], **case.get("policy_overrides", {})}
        try:
            selected = select_candidates(request, fixtures["models"], policy)
            result["routing"][case["name"]] = {"ids": [model["id"] for model in selected]}
        except Exception as error:
            if not hasattr(error, "code"):
                raise
            result["routing"][case["name"]] = {"error": error.code}
    for case in fixtures["costs"]:
        result["costs"][case["name"]] = estimate_cost(
            models[case["model_id"]], case["input_tokens"], case["output_tokens"])
    for case in fixtures["http_errors"]:
        error = normalize_http_error(case["status"])
        result["http_errors"][str(case["status"])] = {
            key: getattr(error, key)
            for key in ("code", "retryable", "request_may_have_executed")
        }
    for case in fixtures["responses"]:
        request = {**fixtures["base_request"], **case.get("request_overrides", {})}
        try:
            response = parse_response(request, models[case["model_id"]], case["body"])
            result["responses"][case["name"]] = {
                key: response.get(key) for key in case.get("expected", response)
            }
        except Exception as error:
            if not hasattr(error, "code"):
                raise
            result["responses"][case["name"]] = {"error": error.code}
    result["input_estimate"] = estimate_input_tokens(fixtures["base_request"])
    for case in fixtures.get("input_estimates", []):
        result["input_estimates"][case["name"]] = estimate_input_tokens({**fixtures["base_request"], **case["request_overrides"]})
    for case in fixtures.get("invalid_requests", []):
        try:
            select_candidates({**fixtures["base_request"], **case["request_overrides"]}, fixtures["models"], fixtures["policy"])
            result["invalid_requests"][case["name"]] = "accepted"
        except Exception as error:
            if not hasattr(error, "code"):
                raise
            result["invalid_requests"][case["name"]] = error.code
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
