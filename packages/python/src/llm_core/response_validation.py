"""Validate injected adapters at the public client trust boundary."""
from .errors import LLMError
from .protocols import finalize_response
from .validation import (MAX_BODY_BYTES, identifier, integer, json_copy,
                         object_fields, strict_json, string)


def validate_usage(usage):
    object_fields(usage, ("input_tokens", "output_tokens", "total_tokens"), code="protocol")
    usage = {key: integer(value, "protocol") if value is not None else None for key, value in usage.items()}
    incoming, outgoing, total = (usage[k] for k in ("input_tokens", "output_tokens", "total_tokens"))
    if all(v is not None for v in (incoming, outgoing, total)) and incoming + outgoing != total:
        raise LLMError("protocol")
    return dict(usage)


def validate_response(request, model, response):
    try:
        object_fields(response, ("version", "request_id", "provider", "model", "text", "tool_calls", "finish_reason", "usage", "cost_nanos", "attempts"),
                      ("json",), code="protocol")
        response = json_copy(response, code="protocol")
        if (integer(response["version"], "protocol") != 1 or
                response["request_id"] != request["id"] or response["provider"] != model["provider"]):
            raise LLMError("protocol")
        response["attempts"] = integer(response["attempts"], "protocol", minimum=1, maximum=5)
        string(response["text"], code="protocol")
        if response["cost_nanos"] is not None:
            response["cost_nanos"] = integer(response["cost_nanos"], "protocol")
        usage = validate_usage(response["usage"])
        normalized = finalize_response(request, model, text=response["text"], calls=response["tool_calls"],
            finish=response["finish_reason"], usage=usage, reported_model=response["model"])
        if (response["cost_nanos"] is not None and response["cost_nanos"] != normalized["cost_nanos"] or
                "json" in response and response["json"] != normalized.get("json")):
            raise LLMError("protocol")
        if model["provider"] != "google" and any("provider_data" in call for call in response["tool_calls"]):
            raise LLMError("protocol")
        normalized["cost_nanos"] = response["cost_nanos"]
        return normalized
    except LLMError as exc:
        raise LLMError(exc.code, request_may_have_executed=True) from None
    except Exception:
        raise LLMError("protocol", request_may_have_executed=True) from None


class StreamValidator:
    def __init__(self, request, model):
        self.request, self.model = request, model
        self.started, self.ended, self.text, self.bytes = False, False, "", 0
        self.events = 0
        self.calls = {}

    def accept(self, event):
        try:
            self.events += 1
            if self.events > 100_000 or type(event) is not dict or self.ended:
                raise LLMError("protocol")
            event = json_copy(event, code="protocol")
            kind = event.get("type")
            if kind == "start":
                object_fields(event, ("type", "request_id", "provider", "model"), code="protocol")
                if (self.started or event["request_id"] != self.request["id"] or event["provider"] != self.model["provider"]
                        or event["model"] != self.model["model"]):
                    raise LLMError("protocol")
                if event["model"] is not None:
                    string(event["model"], code="protocol", maximum=256, empty=False)
                self.started = True
            elif not self.started:
                raise LLMError("protocol")
            elif kind == "text_delta":
                object_fields(event, ("type", "text"), code="protocol")
                string(event["text"], code="protocol")
                self.text += event["text"]
                self.bytes += len(event["text"].encode("utf-8"))
            elif kind == "tool_call_delta":
                object_fields(event, ("type", "index"), ("id", "name", "arguments_delta"), code="protocol")
                event["index"] = integer(event["index"], "protocol", maximum=63)
                call = self.calls.setdefault(event["index"], {"id": "", "name": "", "arguments": ""})
                for key in ("id", "name", "arguments_delta"):
                    if key in event:
                        string(event[key], code="protocol", maximum=MAX_BODY_BYTES if key == "arguments_delta" else 256)
                        self.bytes += len(event[key].encode("utf-8"))
                if "id" in event:
                    if call["id"] and call["id"] != event["id"]:
                        raise LLMError("protocol")
                    call["id"] = event["id"]
                call["name"] += event.get("name", "")
                call["arguments"] += event.get("arguments_delta", "")
            elif kind == "usage":
                object_fields(event, ("type", "usage"), code="protocol")
                event["usage"] = validate_usage(event["usage"])
            elif kind == "end":
                object_fields(event, ("type", "response"), code="protocol")
                result = validate_response(self.request, self.model, event["response"])
                if result["text"] != self.text:
                    raise LLMError("protocol")
                if sorted(self.calls) != list(range(len(self.calls))) or len(self.calls) != len(result["tool_calls"]):
                    raise LLMError("protocol")
                for index, final in enumerate(result["tool_calls"]):
                    partial = self.calls[index]
                    arguments = strict_json(partial["arguments"] or "{}", code="protocol")
                    if (partial["id"] != final["id"] or partial["name"] != final["name"] or
                            arguments != final["arguments"]):
                        raise LLMError("protocol")
                self.ended = True
                event["response"] = result
            else:
                raise LLMError("protocol")
            if self.bytes > MAX_BODY_BYTES:
                raise LLMError("protocol")
            return event
        except LLMError as exc:
            raise LLMError(exc.code, request_may_have_executed=True) from None
        except Exception:
            raise LLMError("protocol", request_may_have_executed=True) from None
