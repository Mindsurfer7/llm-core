"""Strict, bounded public wire validation and local JSON Schema enforcement."""
from __future__ import annotations

import json
import math
import re
from copy import deepcopy

from jsonschema import Draft7Validator, FormatChecker
from jsonschema.exceptions import SchemaError, ValidationError
from jsonschema.validators import validator_for
import rfc8785

from .errors import LLMError, safe_boundary

MAX_INTEGER = 9_007_199_254_740_991
MAX_BODY_BYTES = 1_048_576
CAPABILITIES = frozenset({"tools", "json_schema", "streaming", "reasoning"})
CLASSIFICATIONS = frozenset({"public", "internal", "confidential", "secret"})
PROVIDERS = frozenset({"openai", "anthropic", "google", "openai_compatible"})
FORMATS = frozenset({"date", "time", "date-time", "email", "hostname", "ipv4", "ipv6", "uri", "uri-reference", "uuid", "regex"})
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}\Z")
_TOOL_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_-]{0,63}\Z")
_FORMAT_CHECKER = FormatChecker()


@_FORMAT_CHECKER.checks("email")
def _portable_email(value):
    # Match the public TypeScript package's ASCII dot-atom/domain contract.
    # jsonschema's default email checker only tests for an @ character.
    if type(value) is not str:
        return True
    atom = r"[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
    label = r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
    return re.fullmatch(atom + r"(?:\." + atom + r")*@(?:" + label + r"\.)+" + label,
                        value, re.IGNORECASE | re.ASCII) is not None


@_FORMAT_CHECKER.checks("hostname")
def _portable_hostname(value):
    if type(value) is not str:
        return True
    host = value.removesuffix(".")
    return (1 <= len(host) <= 253 and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label,
           re.IGNORECASE | re.ASCII) is not None for label in host.split(".")))


def fail(code: str, *, executed: bool = False):
    raise LLMError(code, request_may_have_executed=executed)


def integer(value, code="invalid_request", *, minimum=0, maximum=MAX_INTEGER):
    if (type(value) not in (int, float) or not minimum <= value <= maximum or
            type(value) is float and (not math.isfinite(value) or not value.is_integer())):
        fail(code)
    return int(value)


def identifier(value, code="invalid_request"):
    if type(value) is not str or not _ID.fullmatch(value):
        fail(code)
    return value


def object_fields(value, required, optional=(), *, code="invalid_request"):
    if type(value) is not dict or not set(required) <= value.keys() or value.keys() - set(required) - set(optional):
        fail(code)


def string(value, *, code="invalid_request", maximum=MAX_BODY_BYTES, empty=True):
    if type(value) is not str or (not empty and not value) or len(value) > maximum:
        fail(code)
    try:
        value.encode("utf-8")
    except UnicodeError:
        fail(code)
    return value


def json_copy(value, *, code="invalid_request", max_bytes=MAX_BODY_BYTES):
    """Reject non-JSON objects, nonfinite values, cycles and excessive nesting."""
    nodes = 0

    def walk(node, depth):
        nonlocal nodes
        nodes += 1
        if depth > 40 or nodes > 50_000:
            fail(code)
        kind = type(node)
        if node is None or kind is bool:
            return
        if kind is str:
            string(node, code=code)
        elif kind is int:
            if abs(node) > MAX_INTEGER:
                fail(code)
        elif kind is float:
            if not math.isfinite(node) or abs(node) > MAX_INTEGER:
                fail(code)
        elif kind is list:
            for item in node:
                walk(item, depth + 1)
        elif kind is dict:
            for key, item in node.items():
                string(key, code=code, maximum=4096)
                walk(item, depth + 1)
        else:
            fail(code)
    walk(value, 0)
    try:
        if len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()) > max_bytes:
            fail(code)
        return deepcopy(value)
    except (ValueError, TypeError, RecursionError, UnicodeError):
        fail(code)


def compact_json(value) -> str:
    return rfc8785.dumps(value).decode("utf-8")


def strict_json(payload, *, code="protocol", executed=True):
    if type(payload) is dict:
        try:
            return json_copy(payload, code=code)
        except LLMError:
            fail(code, executed=executed)
    if type(payload) not in (bytes, str) or len(payload) > MAX_BODY_BYTES:
        fail(code, executed=executed)

    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError
            result[key] = value
        return result

    def nonfinite(_):
        raise ValueError
    try:
        if type(payload) is bytes:
            payload = payload.decode("utf-8", errors="strict")
        result = json.loads(payload, object_pairs_hook=pairs, parse_constant=nonfinite)
        return json_copy(result, code=code)
    except (ValueError, TypeError, UnicodeError, RecursionError, OverflowError):
        fail(code, executed=executed)


def validate_schema(schema, *, code="invalid_request"):
    if type(schema) is not dict:
        fail(code)
    json_copy(schema, code=code, max_bytes=65536)

    def refs(node, depth=0):
        if depth > 32:
            fail(code)
        if type(node) is dict:
            for key, value in node.items():
                if key in ("$ref", "$dynamicRef", "$recursiveRef") and (type(value) is not str or not value.startswith("#")):
                    fail(code)
                if key == "pattern" and (type(value) is not str or len(value) > 512):
                    fail(code)
                if key == "format" and (type(value) is not str or value not in FORMATS or value not in FormatChecker.checkers):
                    fail(code)
                if key == "$schema" and value not in (
                        "https://json-schema.org/draft/2020-12/schema",
                        "http://json-schema.org/draft-07/schema#"):
                    fail(code)
                refs(value, depth + 1)
        elif type(node) is list:
            for value in node:
                refs(value, depth + 1)
    refs(schema)
    try:
        validator_for(schema, default=Draft7Validator).check_schema(schema)
    except (SchemaError, ValueError, TypeError, RecursionError):
        fail(code)


def validate_provider_data(data, *, code="invalid_request"):
    object_fields(data, ("google",), code=code)
    object_fields(data["google"], ("thought_signature",), code=code)
    value = string(data["google"]["thought_signature"], code=code, maximum=65536, empty=False)
    if len(value.encode("utf-8")) > 65536:
        fail(code)


def validate_against_schema(value, schema):
    try:
        validate_schema(schema)
        validator_for(schema, default=Draft7Validator)(schema, format_checker=_FORMAT_CHECKER).validate(value)
    except Exception:
        # Resolver/schema errors cannot expose private values via exception text.
        fail("schema", executed=True)


def _unique_strings(values, allowed=None, *, code="invalid_request", max_items=128):
    if type(values) is not list or len(values) > max_items or any(type(v) is not str for v in values):
        fail(code)
    if len(set(values)) != len(values) or allowed is not None and any(v not in allowed for v in values):
        fail(code)
    return values


@safe_boundary("invalid_request")
def validate_request(request):
    object_fields(request, ("version", "id", "project_id", "task", "messages", "max_output_tokens", "data_classification"),
                  ("model", "temperature", "response_schema", "tools", "tool_choice", "reasoning", "required_capabilities"))
    result = json_copy(request)
    if integer(request["version"]) != 1:
        fail("invalid_request")
    result["version"] = 1
    for key in ("id", "project_id", "task"):
        identifier(request[key])
    result["max_output_tokens"] = integer(request["max_output_tokens"], minimum=1, maximum=1_000_000)
    if request["data_classification"] not in CLASSIFICATIONS:
        fail("invalid_request")
    if "model" in request:
        identifier(request["model"])
    if "temperature" in request:
        value = request["temperature"]
        if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= 2:
            fail("invalid_request")
    if "reasoning" in request and request["reasoning"] not in ("low", "medium", "high"):
        fail("invalid_request")
    if "response_schema" in request:
        validate_schema(request["response_schema"])
    if "required_capabilities" in request:
        _unique_strings(request["required_capabilities"], CAPABILITIES)
    if "tool_choice" in request and request["tool_choice"] not in ("auto", "none", "required"):
        fail("invalid_request")
    tools = request.get("tools", [])
    if type(tools) is not list or len(tools) > 64:
        fail("invalid_request")
    tool_names = set()
    for tool in tools:
        object_fields(tool, ("name", "parameters"), ("description",))
        if type(tool["name"]) is not str or not _TOOL_NAME.fullmatch(tool["name"]) or tool["name"] in tool_names:
            fail("invalid_request")
        tool_names.add(tool["name"])
        validate_schema(tool["parameters"])
        if "description" in tool:
            string(tool["description"], maximum=4096)
    if "tool_choice" in request and not tools:
        fail("invalid_request")
    messages = request["messages"]
    if type(messages) is not list or not 1 <= len(messages) <= 1024:
        fail("invalid_request")
    ids, pending, non_system = set(), set(), False
    for message in messages:
        object_fields(message, ("role", "content"), ("tool_call_id", "tool_calls"))
        if message["role"] not in ("system", "user", "assistant", "tool"):
            fail("invalid_request")
        if message["role"] == "system":
            if non_system:
                fail("invalid_request")
        else:
            non_system = True
        if message["role"] != "tool" and pending:
            fail("invalid_request")
        string(message["content"])
        if message["role"] == "tool":
            if message.get("tool_call_id") not in pending or "tool_calls" in message:
                fail("invalid_request")
            pending.remove(message["tool_call_id"])
        elif "tool_call_id" in message:
            fail("invalid_request")
        if "tool_calls" in message:
            if message["role"] != "assistant" or type(message["tool_calls"]) is not list or not 1 <= len(message["tool_calls"]) <= 64:
                fail("invalid_request")
            for call in message["tool_calls"]:
                object_fields(call, ("id", "name", "arguments"), ("provider_data",))
                identifier(call["id"])
                if (call["id"] in ids or type(call["name"]) is not str or not _TOOL_NAME.fullmatch(call["name"])
                        or type(call["arguments"]) is not dict):
                    fail("invalid_request")
                ids.add(call["id"])
                pending.add(call["id"])
                if "provider_data" in call:
                    validate_provider_data(call["provider_data"])
    if not non_system or pending:
        fail("invalid_request")
    return result


@safe_boundary("configuration")
def validate_model(model):
    object_fields(model, ("id", "provider", "model", "capabilities", "context_window", "max_output_tokens",
                         "allowed_classifications", "input_nanos_per_token", "output_nanos_per_token"),
                  ("reasoning_levels", "enabled"), code="configuration")
    result = json_copy(model, code="configuration")
    identifier(model["id"], "configuration")
    identifier(model["model"], "configuration")
    if model["provider"] not in PROVIDERS:
        fail("configuration")
    _unique_strings(model["capabilities"], CAPABILITIES, code="configuration")
    _unique_strings(model["allowed_classifications"], CLASSIFICATIONS, code="configuration")
    for key in ("context_window", "max_output_tokens"):
        result[key] = integer(model[key], "configuration", minimum=1)
    for key in ("input_nanos_per_token", "output_nanos_per_token"):
        result[key] = integer(model[key], "configuration")
    if model["max_output_tokens"] > model["context_window"]:
        fail("configuration")
    if "enabled" in model and type(model["enabled"]) is not bool:
        fail("configuration")
    if "reasoning_levels" in model:
        _unique_strings(model["reasoning_levels"], {"low", "medium", "high"}, code="configuration")
    return result


@safe_boundary("configuration")
def validate_policy(policy, model_ids):
    object_fields(policy, ("allowed_providers", "routes"),
                  ("allowed_models", "max_attempts", "timeout_ms", "retry_ambiguous", "max_retry_delay_ms"), code="configuration")
    result = json_copy(policy, code="configuration")
    _unique_strings(policy["allowed_providers"], PROVIDERS, code="configuration")
    if "allowed_models" in policy:
        _unique_strings(policy["allowed_models"], model_ids, code="configuration")
    if type(policy["routes"]) is not dict or len(policy["routes"]) > 1024:
        fail("configuration")
    for task, route in policy["routes"].items():
        if task != "*":
            identifier(task, "configuration")
        _unique_strings(route, model_ids, code="configuration")
    for key, default, minimum, maximum in (("max_attempts", 1, 1, 5), ("timeout_ms", 30000, 1, 2_147_483_647),
                                            ("max_retry_delay_ms", 1000, 0, 2_147_483_647)):
        normalized = integer(policy.get(key, default), "configuration", minimum=minimum, maximum=maximum)
        if key in policy:
            result[key] = normalized
    if "retry_ambiguous" in policy and type(policy["retry_ambiguous"]) is not bool:
        fail("configuration")
    return result
