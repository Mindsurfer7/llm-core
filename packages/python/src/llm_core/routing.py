"""Deterministic policy filtering; no model discovery or invented price data."""
from .errors import LLMError
from .validation import (MAX_INTEGER, compact_json, integer, validate_model,
                         validate_policy, validate_request)


def estimate_input_tokens(request: dict) -> int:
    """Conservative UTF-8-byte admission estimate, not billed token usage."""
    validate_request(request)
    return len(compact_json({"messages": request["messages"],
                            "tools": request.get("tools", []),
                            "response_schema": request.get("response_schema")}).encode("utf-8"))


def required_capabilities(request: dict, *, stream=False) -> set[str]:
    result = set(request.get("required_capabilities", []))
    if request.get("tools") or any(m.get("tool_calls") or m["role"] == "tool" for m in request["messages"]):
        result.add("tools")
    if "response_schema" in request:
        result.add("json_schema")
    if "reasoning" in request:
        result.add("reasoning")
    if stream:
        result.add("streaming")
    return result


def ensure_model(request, model, *, stream=False, context=True):
    if (request["data_classification"] == "secret" or not model.get("enabled", True)
            or request["data_classification"] not in model["allowed_classifications"]
            or request.get("model", model["id"]) != model["id"]):
        raise LLMError("policy_denied")
    if not required_capabilities(request, stream=stream) <= set(model["capabilities"]):
        raise LLMError("unsupported")
    if "reasoning" in request and request["reasoning"] not in model.get("reasoning_levels", []):
        raise LLMError("unsupported")
    if (request["max_output_tokens"] > model["max_output_tokens"] or
            context and estimate_input_tokens(request) + request["max_output_tokens"] > model["context_window"]):
        raise LLMError("context_length")


def select_candidates(request, models, policy) -> list[dict]:
    request = validate_request(request)
    if type(models) is not list or len(models) > 4096:
        raise LLMError("configuration")
    registry = {}
    for raw in models:
        model = validate_model(raw)
        if model["id"] in registry:
            raise LLMError("configuration")
        registry[model["id"]] = model
    policy = validate_policy(policy, set(registry))
    if request["data_classification"] == "secret":
        raise LLMError("policy_denied")
    route = policy["routes"].get(request["task"], policy["routes"].get("*", []))
    allowed = set(policy.get("allowed_models", registry))
    result = []
    for key in route:
        model = registry[key]
        if key not in allowed or model["provider"] not in policy["allowed_providers"]:
            continue
        try:
            ensure_model(request, model)
        except LLMError:
            continue
        result.append(model)
    if not result:
        raise LLMError("policy_denied")
    return result


def estimate_cost(model, input_tokens, output_tokens):
    model = validate_model(model)
    input_tokens = integer(input_tokens, "protocol") if input_tokens is not None else None
    output_tokens = integer(output_tokens, "protocol") if output_tokens is not None else None
    if input_tokens is None or output_tokens is None:
        return None
    cost = input_tokens * model["input_nanos_per_token"] + output_tokens * model["output_nanos_per_token"]
    if cost > MAX_INTEGER:
        raise LLMError("protocol", request_may_have_executed=True)
    return cost
