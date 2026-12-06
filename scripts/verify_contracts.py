"""Validate public schemas and synthetic samples without external resolution."""
import json
from pathlib import Path
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
schema = json.loads((ROOT / "contracts/wire.schema.json").read_text())
Draft202012Validator.check_schema(schema)
fixtures = json.loads((ROOT / "tests/fixtures/conformance.v1.json").read_text())


def validate(name, value):
    Draft202012Validator({**schema, "$ref": f"#/$defs/{name}"}).validate(value)


validate("LLMRequest", fixtures["base_request"])
validate("RoutingPolicy", fixtures["policy"])
for model in fixtures["models"]:
    validate("Model", model)
for case in fixtures["routing"]:
    validate("LLMRequest", {**fixtures["base_request"], **case.get("request_overrides", {})})
    validate("RoutingPolicy", {**fixtures["policy"], **case.get("policy_overrides", {})})
for case in fixtures["responses"]:
    validate("LLMRequest", {**fixtures["base_request"], **case.get("request_overrides", {})})
print("PASS: public contract and all synthetic examples are schema-valid")
