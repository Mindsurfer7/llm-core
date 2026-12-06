"""Bounded incremental SSE framing and provider event normalization."""
from __future__ import annotations

import codecs
from collections.abc import AsyncIterable, Iterable

from .errors import LLMError, safe_boundary
from .protocols import normalize_usage, parse_response
from .validation import compact_json, fail, integer, strict_json


class SSEDecoder:
    def __init__(self, *, max_event_bytes=1_048_576, max_total_bytes=8_388_608, max_events=100_000):
        for value in (max_event_bytes, max_total_bytes, max_events):
            if type(value) is not int or value < 1:
                raise LLMError("configuration")
        self.max_event_bytes, self.max_total_bytes, self.max_events = max_event_bytes, max_total_bytes, max_events
        self._decoder = codecs.getincrementaldecoder("utf-8")("strict")
        self._buffer = ""
        self._data = []
        self._name = None
        self._size = self._total = self._events = 0
        self._first = True

    def _line(self, line):
        if line == "":
            result = None
            if self._data:
                self._events += 1
                if self._events > self.max_events:
                    fail("protocol", executed=True)
                result = {"event": self._name, "data": "\n".join(self._data)}
            self._data, self._name, self._size = [], None, 0
            return result
        self._size += len(line.encode("utf-8")) + 1
        if self._size > self.max_event_bytes:
            fail("protocol", executed=True)
        if line.startswith(":"):
            return None
        key, separator, value = line.partition(":")
        if value.startswith(" "):
            value = value[1:]
        if key == "data":
            self._data.append(value)
        elif key == "event":
            if len(value) > 128 or "\0" in value:
                fail("protocol", executed=True)
            self._name = value
        return None

    def feed(self, chunk):
        if type(chunk) is not bytes:
            fail("protocol", executed=True)
        self._total += len(chunk)
        if self._total > self.max_total_bytes:
            fail("protocol", executed=True)
        try:
            text = self._decoder.decode(chunk, final=False)
        except UnicodeError:
            fail("protocol", executed=True)
        if self._first and text:
            self._first = False
            text = text.removeprefix("\ufeff")
        self._buffer += text
        events = []
        while True:
            positions = [p for p in (self._buffer.find("\n"), self._buffer.find("\r")) if p >= 0]
            if not positions:
                break
            at = min(positions)
            # A CR may be the first half of a CRLF split across chunks.
            if self._buffer[at] == "\r" and at == len(self._buffer) - 1:
                break
            width = 2 if self._buffer[at:at + 2] == "\r\n" else 1
            line, self._buffer = self._buffer[:at], self._buffer[at + width:]
            event = self._line(line)
            if event is not None:
                events.append(event)
        if len(self._buffer.encode("utf-8")) + self._size > self.max_event_bytes:
            fail("protocol", executed=True)
        return events

    def finish(self):
        try:
            tail = self._decoder.decode(b"", final=True)
        except UnicodeError:
            fail("protocol", executed=True)
        if tail:
            self._buffer += tail
        events = []
        if self._buffer.endswith("\r"):
            event = self._line(self._buffer[:-1])
            self._buffer = ""
            if event is not None:
                events.append(event)
        if self._buffer or self._data or self._name is not None:
            fail("protocol", executed=True)
        return events


def parse_sse(chunks: Iterable[bytes], **limits):
    """Yield {event, data}; terminal markers remain provider-level semantics."""
    decoder = SSEDecoder(**limits)
    for chunk in chunks:
        yield from decoder.feed(chunk)
    yield from decoder.finish()


async def parse_sse_async(chunks: AsyncIterable[bytes], **limits):
    decoder = SSEDecoder(**limits)
    async for chunk in chunks:
        for event in decoder.feed(chunk):
            yield event
    for event in decoder.finish():
        yield event


class ProviderStream:
    """Assemble a bounded response while exposing deltas, never tool execution."""
    def __init__(self, request, model):
        self.request, self.model = request, model
        self.provider = model["provider"]
        self.text, self.reported, self.finish_reason = "", None, None
        self.calls, self.blocks = {}, {}
        self.usage = None
        self.started = self.done = False
        self.refusal = None
        self.parts = []
        self.closed_blocks = set()
        self.tool_indices = {}

    def _model(self, reported):
        if reported is not None:
            if type(reported) is not str or not reported or len(reported) > 256:
                fail("protocol", executed=True)
            if self.reported is not None and self.reported != reported:
                fail("protocol", executed=True)
            self.reported = reported

    @safe_boundary("protocol", executed=True)
    def accept(self, event):
        if self.done:
            fail("protocol", executed=True)
        raw = event["data"]
        if raw == "[DONE]":
            if self.provider not in ("openai", "openai_compatible") or self.finish_reason is None:
                fail("protocol", executed=True)
            self.done = True
            return []
        document = strict_json(raw)
        if type(document) is not dict:
            fail("protocol", executed=True)
        if self.provider in ("openai", "openai_compatible"):
            return self._openai(document)
        if self.provider == "anthropic":
            return self._anthropic(document, event["event"])
        return self._google(document)

    def _openai(self, document):
        if "error" in document:
            raise LLMError("unavailable", retryable=True, request_may_have_executed=True)
        self._model(document.get("model"))
        choices = document.get("choices")
        if type(choices) is not list or len(choices) > 1:
            fail("protocol", executed=True)
        events = []
        if document.get("usage") is not None:
            self.usage = document["usage"]
            events.append({"type": "usage", "usage": normalize_usage(self.usage, self.provider)})
        if not choices:
            if document.get("usage") is None:
                fail("protocol", executed=True)
            return events
        choice = choices[0]
        if type(choice) is not dict or integer(choice.get("index"), "protocol") != 0 or self.finish_reason is not None:
            fail("protocol", executed=True)
        delta = choice.get("delta")
        if type(delta) is not dict or delta.get("role", "assistant") != "assistant" or delta.get("function_call") is not None:
            fail("protocol", executed=True)
        self.started = True
        if delta.get("refusal") is not None:
            if type(delta["refusal"]) is not str:
                fail("protocol", executed=True)
            self.refusal = (self.refusal or "") + delta["refusal"]
            if delta["refusal"]:
                events.append({"type": "text_delta", "text": delta["refusal"]})
        if delta.get("content") is not None:
            if type(delta["content"]) is not str:
                fail("protocol", executed=True)
            self.text += delta["content"]
            if delta["content"]:
                events.append({"type": "text_delta", "text": delta["content"]})
        raw_calls = delta.get("tool_calls", [])
        if type(raw_calls) is not list:
            fail("protocol", executed=True)
        for raw in raw_calls:
            if type(raw) is not dict:
                fail("protocol", executed=True)
            index = integer(raw.get("index"), "protocol", maximum=63)
            call = self.calls.setdefault(index, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
            if raw.get("type", "function") != "function" or type(raw.get("function", {})) is not dict:
                fail("protocol", executed=True)
            event = {"type": "tool_call_delta", "index": index}
            if "id" in raw:
                if type(raw["id"]) is not str or (call["id"] and call["id"] != raw["id"]):
                    fail("protocol", executed=True)
                call["id"], event["id"] = raw["id"], raw["id"]
            for key, output in (("name", "name"), ("arguments", "arguments_delta")):
                if key in raw.get("function", {}):
                    value = raw["function"][key]
                    if type(value) is not str:
                        fail("protocol", executed=True)
                    call["function"][key] += value
                    event[output] = value
            events.append(event)
        if choice.get("finish_reason") is not None:
            if choice["finish_reason"] not in ("stop", "length", "tool_calls", "content_filter"):
                fail("protocol", executed=True)
            self.finish_reason = choice["finish_reason"]
        return events

    def _anthropic(self, document, event_name):
        kind = document.get("type")
        if event_name is not None and event_name != kind:
            fail("protocol", executed=True)
        if kind == "ping":
            return []
        if kind == "error":
            raise LLMError("unavailable", retryable=True, request_may_have_executed=True)
        if kind == "message_start":
            if self.started or type(document.get("message")) is not dict:
                fail("protocol", executed=True)
            message = document["message"]
            if message.get("role") != "assistant" or message.get("content") != []:
                fail("protocol", executed=True)
            self.started = True
            self._model(message.get("model"))
            self.usage = message.get("usage")
            return []
        if not self.started:
            fail("protocol", executed=True)
        if kind in {"content_block_start", "content_block_delta", "content_block_stop"}:
            index = integer(document.get("index"), "protocol", maximum=255)
            if self.finish_reason is not None:
                fail("protocol", executed=True)
            if kind == "content_block_start":
                block = document.get("content_block")
                if index in self.blocks or type(block) is not dict or block.get("type") not in {"text", "tool_use", "thinking", "redacted_thinking"}:
                    fail("protocol", executed=True)
                self.blocks[index] = dict(block)
                if block["type"] == "text":
                    if type(block.get("text")) is not str:
                        fail("protocol", executed=True)
                    return [{"type": "text_delta", "text": block["text"]}] if block["text"] else []
                if block["type"] == "tool_use":
                    self.calls[index] = ""
                    self.tool_indices[index] = len(self.tool_indices)
                    if len(self.tool_indices) > 64 or block.get("input") != {}:
                        fail("protocol", executed=True)
                    return [{"type": "tool_call_delta", "index": self.tool_indices[index], "id": block.get("id"), "name": block.get("name")}]
                return []
            if index not in self.blocks or index in self.closed_blocks:
                fail("protocol", executed=True)
            if kind == "content_block_stop":
                self.closed_blocks.add(index)
                return []
            delta = document.get("delta")
            if type(delta) is not dict:
                fail("protocol", executed=True)
            block = self.blocks[index]
            if delta.get("type") == "text_delta" and block["type"] == "text" and type(delta.get("text")) is str:
                block["text"] += delta["text"]
                return [{"type": "text_delta", "text": delta["text"]}]
            if delta.get("type") == "input_json_delta" and block["type"] == "tool_use" and type(delta.get("partial_json")) is str:
                self.calls[index] += delta["partial_json"]
                return [{"type": "tool_call_delta", "index": self.tool_indices[index], "arguments_delta": delta["partial_json"]}]
            if delta.get("type") in {"thinking_delta", "signature_delta"} and block["type"] == "thinking":
                return []
            fail("protocol", executed=True)
        if kind == "message_delta":
            delta = document.get("delta")
            if type(delta) is not dict or self.finish_reason is not None or set(self.blocks) != self.closed_blocks:
                fail("protocol", executed=True)
            if delta.get("stop_reason") is not None:
                self.finish_reason = delta["stop_reason"]
            if "usage" in document:
                if type(document["usage"]) is not dict:
                    fail("protocol", executed=True)
                self.usage = {**(self.usage or {}), **document["usage"]}
                return [{"type": "usage", "usage": normalize_usage(self.usage, self.provider)}]
            return []
        if kind == "message_stop" and self.finish_reason is not None and set(self.blocks) == self.closed_blocks:
            self.done = True
            return []
        fail("protocol", executed=True)

    def _google(self, document):
        if "error" in document:
            raise LLMError("unavailable", retryable=True, request_may_have_executed=True)
        self._model(document.get("modelVersion"))
        if document.get("promptFeedback", {}).get("blockReason") not in (None, "BLOCK_REASON_UNSPECIFIED"):
            raise LLMError("refusal", request_may_have_executed=True)
        candidates = document.get("candidates", [])
        if type(candidates) is not list or len(candidates) > 1:
            fail("protocol", executed=True)
        events = []
        if document.get("usageMetadata") is not None:
            self.usage = document["usageMetadata"]
            events.append({"type": "usage", "usage": normalize_usage(self.usage, self.provider)})
        if not candidates:
            if document.get("usageMetadata") is None:
                fail("protocol", executed=True)
            return events
        candidate = candidates[0]
        if type(candidate) is not dict or integer(candidate.get("index", 0), "protocol") != 0 or self.finish_reason is not None:
            fail("protocol", executed=True)
        content = candidate.get("content", {})
        if type(content) is not dict or content.get("role", "model") != "model" or type(content.get("parts", [])) is not list:
            fail("protocol", executed=True)
        for part in content.get("parts", []):
            if type(part) is not dict:
                fail("protocol", executed=True)
            if part.get("thought") is True:
                continue
            self.parts.append(part)
            if "text" in part and type(part["text"]) is str:
                events.append({"type": "text_delta", "text": part["text"]})
            elif "functionCall" in part and type(part["functionCall"]) is dict:
                fn = part["functionCall"]
                index = len(self.parts) - 1
                self.tool_indices[index] = len(self.tool_indices)
                if len(self.tool_indices) > 64:
                    fail("protocol", executed=True)
                events.append({"type": "tool_call_delta", "index": self.tool_indices[index],
                               "id": fn.get("id", f"call_{index}"), "name": fn.get("name"),
                               "arguments_delta": compact_json(fn.get("args"))})
            else:
                fail("protocol", executed=True)
        self.started = True
        if candidate.get("finishReason") is not None:
            self.finish_reason = candidate["finishReason"]
        return events

    def response(self):
        if not self.started or self.finish_reason is None:
            fail("protocol", executed=True)
        if self.provider in ("openai", "openai_compatible"):
            if not self.done or sorted(self.calls) != list(range(len(self.calls))):
                fail("protocol", executed=True)
            body = {"model": self.reported, "choices": [{"index": 0, "finish_reason": self.finish_reason,
                    "message": {"role": "assistant", "content": self.text, "refusal": self.refusal,
                    "tool_calls": [self.calls[i] for i in sorted(self.calls)]}}], "usage": self.usage}
        elif self.provider == "anthropic":
            if not self.done or sorted(self.blocks) != list(range(len(self.blocks))):
                fail("protocol", executed=True)
            blocks = []
            for index, block in sorted(self.blocks.items()):
                if block["type"] == "tool_use" and self.calls[index]:
                    block["input"] = strict_json(self.calls[index], code="schema")
                blocks.append(block)
            body = {"type": "message", "role": "assistant", "model": self.reported,
                    "content": blocks, "usage": self.usage, "stop_reason": self.finish_reason}
        else:
            body = {"modelVersion": self.reported, "candidates": [{"index": 0,
                    "content": {"role": "model", "parts": self.parts}, "finishReason": self.finish_reason}],
                    "usageMetadata": self.usage}
        return parse_response(self.request, self.model, body)
