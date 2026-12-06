"""Synthetic wire/protocol oracles; no credentials or provider calls."""
from copy import deepcopy
import json
from pathlib import Path
import unittest

from llm_core import (LLMError, estimate_cost, estimate_input_tokens,
                      normalize_http_error, parse_response, prepare_request,
                      select_candidates)


ROOT = Path(__file__).resolve().parents[3]
FIXTURES = json.loads((ROOT / "tests/fixtures/conformance.v1.json").read_text())


def model(provider="openai", **changes):
    return {"id": "fixture", "provider": provider, "model": "fixture-model",
            "capabilities": ["tools", "json_schema", "streaming", "reasoning"],
            "reasoning_levels": ["low", "medium", "high"], "context_window": 16384,
            "max_output_tokens": 4096, "allowed_classifications": ["public", "confidential"],
            "input_nanos_per_token": 2, "output_nanos_per_token": 3, **changes}


def request(**changes):
    return {"version": 1, "id": "fixture-request", "project_id": "fixture-project", "task": "chat",
            "messages": [{"role": "system", "content": "Answer."}, {"role": "user", "content": "Hello 🌊"}],
            "max_output_tokens": 64, "data_classification": "public", **changes}


def envelope(text="Hello", **changes):
    return {"model": "fixture-reported", "choices": [{"index": 0, "finish_reason": "stop",
            "message": {"role": "assistant", "content": text}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}, **changes}


TOOL = {"name": "lookup", "description": "Read-only synthetic lookup.", "parameters": {
    "type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"], "additionalProperties": False}}
SCHEMA = {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"], "additionalProperties": False}


class SharedConformance(unittest.TestCase):
    def test_shared_routing(self):
        for case in FIXTURES["routing"]:
            with self.subTest(case=case["name"]):
                req = {**FIXTURES["base_request"], **case["request_overrides"]}
                policy = {**FIXTURES["policy"], **case.get("policy_overrides", {})}
                if "error" in case:
                    with self.assertRaises(LLMError) as caught:
                        select_candidates(req, FIXTURES["models"], policy)
                    self.assertEqual(caught.exception.code, case["error"])
                else:
                    result = select_candidates(req, FIXTURES["models"], policy)
                    self.assertEqual([m["id"] for m in result], case["expected_ids"])

    def test_shared_costs(self):
        models = {m["id"]: m for m in FIXTURES["models"]}
        for case in FIXTURES["costs"]:
            with self.subTest(case=case["name"]):
                self.assertEqual(estimate_cost(models[case["model_id"]], case["input_tokens"], case["output_tokens"]), case["expected"])

    def test_shared_responses(self):
        models = {m["id"]: m for m in FIXTURES["models"]}
        for case in FIXTURES["responses"]:
            with self.subTest(case=case["name"]):
                req = {**FIXTURES["base_request"], **case["request_overrides"]}
                if "error" in case:
                    with self.assertRaises(LLMError) as caught:
                        parse_response(req, models[case["model_id"]], case["body"])
                    self.assertEqual(caught.exception.code, case["error"])
                else:
                    result = parse_response(req, models[case["model_id"]], case["body"])
                    for key, value in case["expected"].items():
                        self.assertEqual(result[key], value)

    def test_shared_http_errors(self):
        for case in FIXTURES["http_errors"]:
            result = normalize_http_error(case["status"])
            for key, value in case.items():
                if key != "status":
                    self.assertEqual(getattr(result, key), value)

    def test_estimate_is_exact_utf8_canonical_bytes(self):
        self.assertEqual(estimate_input_tokens(FIXTURES["base_request"]), FIXTURES["input_estimate"]["expected"])


class ProtocolTests(unittest.TestCase):
    def test_refusal_only_preserves_provider_text(self):
        body = envelope(None)
        body["choices"][0]["message"]["refusal"] = "Cannot answer"
        result = parse_response(request(), model(), body)
        self.assertEqual(result["text"], "Cannot answer")
        self.assertEqual(result["finish_reason"], "refusal")

    def test_portable_email_rejects_single_label_and_empty_local_parts(self):
        schema = {"type": "string", "format": "email"}
        for value in ("a@b", "@example.com", "a..b@example.com"):
            with self.subTest(value=value), self.assertRaises(LLMError) as caught:
                parse_response(request(response_schema=schema), model(), envelope(json.dumps(value)))
            self.assertEqual(caught.exception.code, "schema")
        self.assertEqual(parse_response(request(response_schema=schema), model(), envelope('"a@example.com"'))["json"], "a@example.com")

    def test_openai_payload_no_storage_or_secrets(self):
        prepared = prepare_request(request(tools=[TOOL], response_schema=SCHEMA), model(), stream=True)
        self.assertEqual(prepared["path"], "/v1/chat/completions")
        body = prepared["body"]
        self.assertFalse(body["store"])
        self.assertEqual(body["n"], 1)
        self.assertEqual(body["stream_options"], {"include_usage": True})
        self.assertEqual(body["tools"][0]["function"], TOOL)
        self.assertEqual(body["response_format"]["json_schema"]["schema"], SCHEMA)
        self.assertNotIn("project_id", json.dumps(body))

    def test_anthropic_payload_preserves_schema_and_tools(self):
        prepared = prepare_request(request(tools=[TOOL], tool_choice="required", response_schema=SCHEMA, reasoning="high"), model("anthropic"))
        body = prepared["body"]
        self.assertEqual(prepared["path"], "/v1/messages")
        self.assertEqual(body["output_config"]["format"]["schema"], SCHEMA)
        self.assertEqual(body["output_config"]["effort"], "high")
        self.assertEqual(body["tool_choice"], {"type": "any"})
        self.assertEqual(body["system"], [{"type": "text", "text": "Answer."}])
        self.assertEqual(body["tools"][0]["input_schema"], TOOL["parameters"])

    def test_google_payload_safe_path_and_json_schema(self):
        prepared = prepare_request(request(tools=[TOOL], tool_choice="none", response_schema=SCHEMA, reasoning="medium"), model("google", model="model/with:part"), stream=True)
        self.assertEqual(prepared["path"], "/v1beta/models/model%2Fwith%3Apart:streamGenerateContent?alt=sse")
        self.assertEqual(prepared["body"]["generationConfig"]["responseJsonSchema"], SCHEMA)
        self.assertEqual(prepared["body"]["toolConfig"]["functionCallingConfig"]["mode"], "NONE")

    def test_immutable_input_and_returned_policy_snapshots(self):
        req, m = request(tools=[deepcopy(TOOL)]), model()
        before = deepcopy(req)
        prepared = prepare_request(req, m)
        prepared["body"]["tools"][0]["function"]["parameters"]["properties"].clear()
        self.assertEqual(req, before)

    def test_secret_denied_even_pure_protocol(self):
        with self.assertRaises(LLMError) as caught:
            prepare_request(request(data_classification="secret"), model(allowed_classifications=["secret"]))
        self.assertEqual(caught.exception.code, "policy_denied")

    def test_no_fallback_to_missing_capability(self):
        with self.assertRaises(LLMError) as caught:
            prepare_request(request(tools=[TOOL]), model(capabilities=[]))
        self.assertEqual(caught.exception.code, "unsupported")

    def test_unknown_fields_invalid_bools_nonfinite(self):
        for override in ({"max_output_tokens": True}, {"temperature": float("nan")}, {"model": "x\n"}, {"unknown": "field"}):
            with self.subTest(override=override), self.assertRaises(LLMError):
                prepare_request(request(**override), model())

    def test_remote_schema_references_never_resolved(self):
        for schema in ({"$ref": "http://169.254.169.254/metadata"},
                       {"type": "object", "properties": {"x": {"$dynamicRef": "https://example.com/schema"}}}):
            with self.assertRaises(LLMError) as caught:
                prepare_request(request(response_schema=schema), model())
            self.assertFalse(caught.exception.request_may_have_executed)

    def test_local_schema_refs_validate(self):
        schema = {"$defs": {"value": {"type": "boolean"}}, "type": "object", "properties": {"ok": {"$ref": "#/$defs/value"}},
                  "required": ["ok"], "additionalProperties": False}
        self.assertEqual(parse_response(request(response_schema=schema), model(), envelope('{"ok":true}'))["json"], {"ok": True})

    def test_duplicate_outer_and_inner_json_rejected(self):
        for payload in (b'{"choices":[],"choices":[]}', b'{"choices":NaN}', b'\xff'):
            with self.assertRaises(LLMError) as caught:
                parse_response(request(), model(), payload)
            self.assertTrue(caught.exception.request_may_have_executed)
        with self.assertRaises(LLMError) as caught:
            parse_response(request(response_schema=SCHEMA), model(), envelope('{"ok":true,"ok":false}'))
        self.assertEqual(caught.exception.code, "schema")

    def test_invalid_usage_never_becomes_free(self):
        for usage in ({"prompt_tokens": True}, {"completion_tokens": -1},
                      {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 9}):
            with self.assertRaises(LLMError):
                parse_response(request(), model(), envelope(usage=usage))

    def test_unknown_usage_and_identity_preserved(self):
        data = envelope()
        del data["usage"], data["model"]
        result = parse_response(request(), model(), data)
        self.assertIsNone(result["model"])
        self.assertIsNone(result["usage"]["input_tokens"])
        self.assertIsNone(result["cost_nanos"])

    def test_valid_tool_calls_only_names_and_schema_requested(self):
        data = envelope()
        data["choices"][0].update(finish_reason="tool_calls", message={"role": "assistant", "content": None,
            "tool_calls": [{"id": "call-1", "type": "function", "function": {"name": "lookup", "arguments": '{"q":"hello"}'}}]})
        result = parse_response(request(tools=[TOOL]), model(), data)
        self.assertEqual(result["tool_calls"], [{"id": "call-1", "name": "lookup", "arguments": {"q": "hello"}}])
        for key, value in (("name", "execute_shell"), ("arguments", '{"q":false}')):
            changed = deepcopy(data)
            changed["choices"][0]["message"]["tool_calls"][0]["function"][key] = value
            with self.assertRaises(LLMError):
                parse_response(request(tools=[TOOL]), model(), changed)

    def test_tool_history_and_google_thought_signature_roundtrip(self):
        raw = {"candidates": [{"content": {"role": "model", "parts": [{"functionCall": {
            "id": "g1", "name": "lookup", "args": {"q": "hello"}}, "thoughtSignature": "opaque_fixture"}]}, "finishReason": "STOP"}]}
        result = parse_response(request(tools=[TOOL]), model("google"), raw)
        history = [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "", "tool_calls": result["tool_calls"]},
                   {"role": "tool", "tool_call_id": "g1", "content": "found"}]
        req = request(tools=[TOOL], messages=history)
        payload = prepare_request(req, model("google"))["body"]
        self.assertEqual(payload["contents"][1]["parts"][0]["thoughtSignature"], "opaque_fixture")
        self.assertEqual(payload["contents"][2]["parts"][0]["functionResponse"]["name"], "lookup")
        with self.assertRaises(LLMError) as caught:
            prepare_request(req, model("openai"))
        self.assertEqual(caught.exception.code, "unsupported")

    def test_google_thought_usage_is_costed(self):
        body = {"candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 2, "thoughtsTokenCount": 3,
                                  "toolUsePromptTokenCount": 1, "totalTokenCount": 16}}
        result = parse_response(request(), model("google"), body)
        self.assertEqual(result["usage"], {"input_tokens": 11, "output_tokens": 5, "total_tokens": 16})
        self.assertEqual(result["cost_nanos"], 37)

    def test_anthropic_cache_cost_remains_unknown(self):
        body = {"type": "message", "role": "assistant", "content": [{"type": "text", "text": "hi"}], "stop_reason": "end_turn",
                "usage": {"input_tokens": 10, "output_tokens": 2, "cache_read_input_tokens": 20}}
        result = parse_response(request(), model("anthropic"), body)
        self.assertEqual(result["usage"]["input_tokens"], 30)
        self.assertIsNone(result["cost_nanos"])

    def test_no_provider_error_text_in_http_errors(self):
        for status in (401, 429, 500, 302, True):
            error = normalize_http_error(status, 10 ** 12)
            self.assertLess(len(str(error)), 100)
            if error.retry_after_ms is not None:
                self.assertLessEqual(error.retry_after_ms, 86_400_000)

    def test_cost_overflow_and_invalid_counts(self):
        for value in (True, -1, 0.5, float("inf")):
            with self.assertRaises(LLMError):
                estimate_cost(model(), value, 1)
        with self.assertRaises(LLMError):
            estimate_cost(model(input_nanos_per_token=9_007_199_254_740_991), 2, 0)
