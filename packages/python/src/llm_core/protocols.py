"""Pure provider codecs. No keys, HTTP calls, retries, telemetry, or state."""
from __future__ import annotations

from copy import deepcopy
from urllib.parse import quote

from .errors import LLMError, safe_boundary
from .routing import ensure_model, estimate_cost
from .validation import (compact_json, fail, identifier, integer, json_copy, strict_json,
                         string, validate_against_schema, validate_model,
                         validate_provider_data, validate_request)


def _history_for(request, provider):
    for message in request["messages"]:
        for call in message.get("tool_calls", []):
            if call.get("provider_data") and provider != "google":
                raise LLMError("unsupported")


def _openai_messages(request):
    messages = []
    for message in request["messages"]:
        item = {"role": message["role"], "content": message["content"]}
        if "tool_call_id" in message:
            item["tool_call_id"] = message["tool_call_id"]
        if "tool_calls" in message:
            item["tool_calls"] = [{"id": c["id"], "type": "function", "function": {
                "name": c["name"], "arguments": compact_json(c["arguments"])}}
                for c in message["tool_calls"]]
        messages.append(item)
    return messages


def _anthropic_messages(request):
    system, messages = [], []
    for message in request["messages"]:
        role = message["role"]
        if role == "system":
            system.append({"type": "text", "text": message["content"]})
            continue
        if role == "tool":
            blocks = [{"type": "tool_result", "tool_use_id": message["tool_call_id"],
                       "content": message["content"]}]
            role = "user"
        else:
            blocks = [{"type": "text", "text": message["content"]}] if message["content"] else []
            blocks += [{"type": "tool_use", "id": c["id"], "name": c["name"], "input": c["arguments"]}
                       for c in message.get("tool_calls", [])]
            if not blocks:
                blocks = [{"type": "text", "text": ""}]
        if messages and messages[-1]["role"] == role:
            messages[-1]["content"].extend(blocks)
        else:
            messages.append({"role": role, "content": blocks})
    if not messages:
        raise LLMError("invalid_request")
    return system, messages


def _google_messages(request):
    system, contents, names = [], [], {}
    for message in request["messages"]:
        role = message["role"]
        if role == "system":
            system.append({"text": message["content"]})
            continue
        if role == "tool":
            # Tool text is application evidence, never reparsed as instructions.
            parts = [{"functionResponse": {"id": message["tool_call_id"],
                      "name": names[message["tool_call_id"]],
                      "response": {"result": message["content"]}}}]
            role = "user"
        else:
            role = "model" if role == "assistant" else "user"
            parts = [{"text": message["content"]}] if message["content"] else []
            for call in message.get("tool_calls", []):
                names[call["id"]] = call["name"]
                part = {"functionCall": {"id": call["id"], "name": call["name"], "args": call["arguments"]}}
                if "provider_data" in call:
                    part["thoughtSignature"] = call["provider_data"]["google"]["thought_signature"]
                parts.append(part)
            if not parts:
                parts = [{"text": ""}]
        if contents and contents[-1]["role"] == role:
            contents[-1]["parts"].extend(parts)
        else:
            contents.append({"role": role, "parts": parts})
    if not contents:
        raise LLMError("invalid_request")
    return system, contents


@safe_boundary("invalid_request")
def prepare_request(request, model, *, stream=False):
    request, model = validate_request(request), validate_model(model)
    if type(stream) is not bool:
        raise LLMError("invalid_request")
    ensure_model(request, model, stream=stream)
    provider = model["provider"]
    _history_for(request, provider)
    tools = request.get("tools", [])
    if provider in ("openai", "openai_compatible"):
        body = {"model": model["model"], "messages": _openai_messages(request),
                "max_completion_tokens": request["max_output_tokens"],
                "store": False, "stream": stream, "n": 1}
        if stream:
            body["stream_options"] = {"include_usage": True}
        if "temperature" in request:
            body["temperature"] = request["temperature"]
        if "reasoning" in request:
            body["reasoning_effort"] = request["reasoning"]
        if "response_schema" in request:
            body["response_format"] = {"type": "json_schema", "json_schema": {
                "name": "llm_core_response", "strict": True, "schema": request["response_schema"]}}
        if tools:
            body["tools"] = [{"type": "function", "function": deepcopy(tool)} for tool in tools]
            body["tool_choice"] = request.get("tool_choice", "auto")
        path = "/v1/chat/completions"
    elif provider == "anthropic":
        system, messages = _anthropic_messages(request)
        body = {"model": model["model"], "messages": messages,
                "max_tokens": request["max_output_tokens"], "stream": stream}
        if system:
            body["system"] = system
        if "temperature" in request:
            if request["temperature"] > 1:
                raise LLMError("unsupported")
            body["temperature"] = request["temperature"]
        if "response_schema" in request or "reasoning" in request:
            body["output_config"] = {}
            if "response_schema" in request:
                body["output_config"]["format"] = {"type": "json_schema", "schema": request["response_schema"]}
            if "reasoning" in request:
                body["output_config"]["effort"] = request["reasoning"]
        if tools:
            body["tools"] = [{"name": t["name"], "input_schema": t["parameters"],
                             **({"description": t["description"]} if "description" in t else {})} for t in tools]
            body["tool_choice"] = {"type": {"auto": "auto", "none": "none", "required": "any"}[request.get("tool_choice", "auto")]}
        path = "/v1/messages"
    else:
        system, contents = _google_messages(request)
        config = {"maxOutputTokens": request["max_output_tokens"], "candidateCount": 1}
        body = {"contents": contents, "generationConfig": config}
        if system:
            body["systemInstruction"] = {"parts": system}
        if "temperature" in request:
            config["temperature"] = request["temperature"]
        if "response_schema" in request:
            config["responseMimeType"] = "application/json"
            config["responseJsonSchema"] = request["response_schema"]
        if "reasoning" in request:
            config["thinkingConfig"] = {"thinkingLevel": request["reasoning"].upper()}
        if tools:
            body["tools"] = [{"functionDeclarations": [{"name": t["name"], "parametersJsonSchema": t["parameters"],
                              **({"description": t["description"]} if "description" in t else {})} for t in tools]}]
            body["toolConfig"] = {"functionCallingConfig": {"mode": {
                "auto": "AUTO", "none": "NONE", "required": "ANY"}[request.get("tool_choice", "auto")]}}
        encoded = quote(model["model"], safe="")
        path = f"/v1beta/models/{encoded}:" + ("streamGenerateContent?alt=sse" if stream else "generateContent")
    return {"provider": provider, "path": path, "body": json_copy(body)}


def _count(value):
    if value is None:
        return None
    try:
        return integer(value, "protocol")
    except LLMError:
        fail("protocol", executed=True)


def normalize_usage(value, provider):
    if value is None:
        return {"input_tokens": None, "output_tokens": None, "total_tokens": None}
    if type(value) is not dict:
        fail("protocol", executed=True)
    if provider in ("openai", "openai_compatible"):
        incoming, outgoing, total = [_count(value.get(k)) for k in ("prompt_tokens", "completion_tokens", "total_tokens")]
    elif provider == "anthropic":
        incoming, outgoing = [_count(value.get(k)) for k in ("input_tokens", "output_tokens")]
        for key in ("cache_creation_input_tokens", "cache_read_input_tokens"):
            extra = _count(value.get(key, 0))
            incoming = incoming + extra if incoming is not None and extra is not None else None
        total = incoming + outgoing if incoming is not None and outgoing is not None else None
    else:
        incoming, outgoing, total = [_count(value.get(k)) for k in ("promptTokenCount", "candidatesTokenCount", "totalTokenCount")]
        thoughts, tool_prompt = _count(value.get("thoughtsTokenCount", 0)), _count(value.get("toolUsePromptTokenCount", 0))
        outgoing = outgoing + thoughts if outgoing is not None and thoughts is not None else None
        incoming = incoming + tool_prompt if incoming is not None and tool_prompt is not None else None
    if incoming is not None and outgoing is not None and total is not None and incoming + outgoing != total:
        fail("protocol", executed=True)
    for count in (incoming, outgoing, total):
        _count(count)
    return {"input_tokens": incoming, "output_tokens": outgoing, "total_tokens": total}


def _calls(request, calls):
    if type(calls) is not list or len(calls) > 64:
        fail("protocol", executed=True)
    if calls and (not request.get("tools") or request.get("tool_choice") == "none"):
        fail("schema", executed=True)
    known = {t["name"]: t for t in request.get("tools", [])}
    seen = set()
    for call in calls:
        if type(call) is not dict or set(call) - {"id", "name", "arguments", "provider_data"}:
            fail("protocol", executed=True)
        if (type(call.get("id")) is not str or not call["id"] or len(call["id"]) > 200
                or call["id"] in seen or type(call.get("name")) is not str or type(call.get("arguments")) is not dict):
            fail("protocol", executed=True)
        seen.add(call["id"])
        identifier(call["id"], "protocol")
        if call["name"] not in known:
            fail("schema", executed=True)
        if "provider_data" in call:
            try:
                validate_provider_data(call["provider_data"], code="protocol")
            except LLMError:
                fail("protocol", executed=True)
        validate_against_schema(call["arguments"], known[call["name"]]["parameters"])


def _identity(value):
    if value is None:
        return None
    try:
        return string(value, code="protocol", maximum=256, empty=False)
    except LLMError:
        fail("protocol", executed=True)


def finalize_response(request, model, *, text, calls, finish, usage, reported_model):
    if type(text) is not str or finish not in {"stop", "tool_calls", "length", "refusal"}:
        fail("protocol", executed=True)
    _calls(request, calls)
    if (finish == "tool_calls") != bool(calls) and finish not in {"length", "refusal"}:
        fail("protocol", executed=True)
    if request.get("tool_choice") == "required" and finish == "stop" and not calls:
        fail("schema", executed=True)
    if usage["output_tokens"] is not None and usage["output_tokens"] > request["max_output_tokens"]:
        fail("protocol", executed=True)
    result = {"version": 1, "request_id": request["id"], "provider": model["provider"],
              "model": _identity(reported_model), "text": text, "tool_calls": calls,
              "finish_reason": finish, "usage": usage,
              "cost_nanos": estimate_cost(model, usage["input_tokens"], usage["output_tokens"]), "attempts": 1}
    if "response_schema" in request and not calls:
        if finish == "refusal":
            fail("refusal", executed=True)
        if finish != "stop":
            fail("protocol", executed=True)
        value = strict_json(text, code="schema")
        validate_against_schema(value, request["response_schema"])
        result["json"] = value
    return result


@safe_boundary("protocol", executed=True)
def parse_response(request, model, body):
    request, model = validate_request(request), validate_model(model)
    document = strict_json(body)
    if type(document) is not dict:
        fail("protocol", executed=True)
    provider = model["provider"]
    calls, text = [], ""
    if provider in ("openai", "openai_compatible"):
        choices = document.get("choices")
        if type(choices) is not list or len(choices) != 1 or type(choices[0]) is not dict:
            fail("protocol", executed=True)
        choice = choices[0]
        if integer(choice.get("index"), "protocol") != 0:
            fail("protocol", executed=True)
        message = choice.get("message")
        if type(message) is not dict or message.get("role") != "assistant" or message.get("function_call") is not None:
            fail("protocol", executed=True)
        text = message.get("content")
        raw_calls = message.get("tool_calls")
        if raw_calls is None:
            raw_calls = []
        if type(raw_calls) is not list:
            fail("protocol", executed=True)
        for raw in raw_calls:
            if type(raw) is not dict or raw.get("type") != "function" or type(raw.get("function")) is not dict:
                fail("protocol", executed=True)
            fn = raw["function"]
            if type(fn.get("arguments")) is not str:
                fail("protocol", executed=True)
            calls.append({"id": raw.get("id"), "name": fn.get("name"),
                          "arguments": strict_json(fn["arguments"], code="schema")})
        if text is None and calls:
            text = ""
        finish = {"stop": "stop", "tool_calls": "tool_calls", "length": "length",
                  "content_filter": "refusal"}.get(choice.get("finish_reason"))
        if message.get("refusal") is not None:
            if type(message["refusal"]) is not str:
                fail("protocol", executed=True)
            if message["refusal"]:
                finish = "refusal"
                text = text or message["refusal"]
        usage = normalize_usage(document.get("usage"), provider)
        reported = document.get("model")
    elif provider == "anthropic":
        if document.get("type") != "message" or document.get("role") != "assistant" or type(document.get("content")) is not list:
            fail("protocol", executed=True)
        for block in document["content"]:
            if type(block) is not dict:
                fail("protocol", executed=True)
            if block.get("type") == "text" and type(block.get("text")) is str:
                text += block["text"]
            elif block.get("type") == "tool_use":
                calls.append({"id": block.get("id"), "name": block.get("name"), "arguments": block.get("input")})
            elif block.get("type") not in {"thinking", "redacted_thinking"}:
                fail("protocol", executed=True)
        finish = {"end_turn": "stop", "stop_sequence": "stop", "tool_use": "tool_calls",
                  "max_tokens": "length", "refusal": "refusal"}.get(document.get("stop_reason"))
        usage = normalize_usage(document.get("usage"), provider)
        reported = document.get("model")
    else:
        feedback = document.get("promptFeedback")
        if type(feedback) is dict and feedback.get("blockReason") not in (None, "BLOCK_REASON_UNSPECIFIED"):
            fail("refusal", executed=True)
        candidates = document.get("candidates")
        if type(candidates) is not list or len(candidates) != 1 or type(candidates[0]) is not dict:
            fail("protocol", executed=True)
        candidate = candidates[0]
        if integer(candidate.get("index", 0), "protocol") != 0:
            fail("protocol", executed=True)
        content = candidate.get("content", {})
        if type(content) is not dict or content.get("role", "model") != "model" or type(content.get("parts", [])) is not list:
            fail("protocol", executed=True)
        for index, part in enumerate(content.get("parts", [])):
            if type(part) is not dict:
                fail("protocol", executed=True)
            if part.get("thought") is True:
                continue
            if "text" in part:
                if type(part["text"]) is not str:
                    fail("protocol", executed=True)
                text += part["text"]
            elif "functionCall" in part:
                fn = part["functionCall"]
                if type(fn) is not dict:
                    fail("protocol", executed=True)
                call = {"id": fn.get("id", f"call_{index}"), "name": fn.get("name"), "arguments": fn.get("args")}
                if "thoughtSignature" in part:
                    call["provider_data"] = {"google": {"thought_signature": part["thoughtSignature"]}}
                calls.append(call)
            else:
                fail("protocol", executed=True)
        finish = {"STOP": "tool_calls" if calls else "stop", "MAX_TOKENS": "length",
                  "SAFETY": "refusal", "RECITATION": "refusal", "BLOCKLIST": "refusal",
                  "PROHIBITED_CONTENT": "refusal", "SPII": "refusal", "IMAGE_SAFETY": "refusal"}.get(candidate.get("finishReason"))
        usage = normalize_usage(document.get("usageMetadata"), provider)
        reported = document.get("modelVersion")
    result = finalize_response(request, model, text=text, calls=calls, finish=finish,
                               usage=usage, reported_model=reported)
    if provider == "anthropic" and type(document.get("usage")) is dict and any(
            document["usage"].get(key) not in (None, 0) for key in ("cache_creation_input_tokens", "cache_read_input_tokens")):
        result["cost_nanos"] = None
    return result
