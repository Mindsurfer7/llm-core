import asyncio
from copy import deepcopy
import json
import unittest

from llm_core import (AnthropicProvider, GoogleProvider, HTTPResponse, LLMClient,
                      LLMError, OpenAIProvider, parse_response)
from test_contracts import SCHEMA, TOOL, envelope, model, request
from test_execution import FakeTransport, client, openai_stream, response, sse


async def chunked(raw, width=7):
    for i in range(0, len(raw), width):
        yield raw[i:i + width]


def anthropic_event(kind, **values):
    return (f"event: {kind}\ndata: " + json.dumps({"type": kind, **values}) + "\n\n").encode()


class ProviderStreamingTests(unittest.IsolatedAsyncioTestCase):
    async def test_openai_tool_arguments_fragmented(self):
        raw = b"".join([
            sse({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call-1", "type": "function",
                "function": {"name": "lookup", "arguments": ""}}]}, "finish_reason": None}]}),
            sse({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": '{"q":'}}]}, "finish_reason": None}]}),
            sse({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": '"hello"}'}}]}, "finish_reason": None}]}),
            sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}),
            sse("[DONE]")])
        fake = FakeTransport([HTTPResponse(200, {}, chunked(raw, 1))])
        events = [e async for e in client(fake).stream(request(tools=[TOOL], response_schema=SCHEMA))]
        self.assertEqual(events[-1]["response"]["tool_calls"], [{"id": "call-1", "name": "lookup", "arguments": {"q": "hello"}}])
        self.assertNotIn("json", events[-1]["response"])
        self.assertEqual(fake.closed, 1)

    async def test_anthropic_text_usage_and_terminal(self):
        raw = b"".join([
            anthropic_event("message_start", message={"type": "message", "role": "assistant", "model": "reported",
                "content": [], "usage": {"input_tokens": 10, "output_tokens": 0}}),
            anthropic_event("content_block_start", index=0, content_block={"type": "text", "text": ""}),
            anthropic_event("content_block_delta", index=0, delta={"type": "text_delta", "text": "Hello"}),
            anthropic_event("content_block_stop", index=0),
            anthropic_event("message_delta", delta={"stop_reason": "end_turn"}, usage={"output_tokens": 2}),
            anthropic_event("message_stop")])
        fake = FakeTransport([HTTPResponse(200, {}, chunked(raw))])
        instance = LLMClient([model("anthropic")], {"allowed_providers": ["anthropic"], "routes": {"*": ["fixture"]}},
            {"anthropic": AnthropicProvider("fixture-key", transport=fake)})
        events = [e async for e in instance.stream(request())]
        self.assertEqual(events[-1]["response"]["text"], "Hello")
        self.assertEqual(events[-1]["response"]["usage"], {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12})

    async def test_anthropic_tool_json_and_truncated_stream(self):
        raw = b"".join([
            anthropic_event("message_start", message={"role": "assistant", "content": [], "usage": {"input_tokens": 10, "output_tokens": 0}}),
            anthropic_event("content_block_start", index=0, content_block={"type": "tool_use", "id": "a1", "name": "lookup", "input": {}}),
            anthropic_event("content_block_delta", index=0, delta={"type": "input_json_delta", "partial_json": '{"q":"hello"}'}),
            anthropic_event("content_block_stop", index=0),
            anthropic_event("message_delta", delta={"stop_reason": "tool_use"}, usage={"output_tokens": 2})])
        for ending, valid in ((b"", False), (anthropic_event("message_stop"), True)):
            fake = FakeTransport([HTTPResponse(200, {}, chunked(raw + ending))])
            adapter = AnthropicProvider("fixture-key", transport=fake)
            if valid:
                events = [e async for e in adapter.stream(request(tools=[TOOL]), model("anthropic"))]
                self.assertEqual(events[-1]["response"]["tool_calls"][0]["arguments"], {"q": "hello"})
            else:
                with self.assertRaises(LLMError) as caught:
                    _ = [e async for e in adapter.stream(request(tools=[TOOL]), model("anthropic"))]
                self.assertEqual(caught.exception.code, "protocol")
            self.assertEqual(fake.closed, 1)

    async def test_google_stream_text_thought_usage(self):
        raw = b"".join([
            sse({"modelVersion": "reported", "candidates": [{"index": 0, "content": {"role": "model", "parts": [{"text": "hidden", "thought": True}]}}]}),
            sse({"candidates": [{"content": {"parts": [{"text": "Hello"}]}}]}),
            sse({"candidates": [{"content": {"parts": []}, "finishReason": "STOP"}], "usageMetadata": {
                "promptTokenCount": 10, "candidatesTokenCount": 2, "thoughtsTokenCount": 3, "totalTokenCount": 15}})])
        fake = FakeTransport([HTTPResponse(200, {}, chunked(raw))])
        instance = LLMClient([model("google")], {"allowed_providers": ["google"], "routes": {"*": ["fixture"]}},
            {"google": GoogleProvider("fixture-key", transport=fake)})
        events = [e async for e in instance.stream(request())]
        self.assertEqual(events[-1]["response"]["text"], "Hello")
        self.assertEqual(events[-1]["response"]["usage"]["output_tokens"], 5)
        self.assertNotIn("hidden", json.dumps(events))

    async def test_google_tool_signature_survives_stream(self):
        raw = sse({"candidates": [{"content": {"parts": [{"functionCall": {"name": "lookup", "args": {"q": "x"}},
                "thoughtSignature": "opaque_fixture"}]}, "finishReason": "STOP"}]})
        fake = FakeTransport([HTTPResponse(200, {}, raw)])
        events = [e async for e in GoogleProvider("fixture-key", transport=fake).stream(request(tools=[TOOL]), model("google"))]
        self.assertEqual(events[-1]["response"]["tool_calls"][0]["provider_data"], {"google": {"thought_signature": "opaque_fixture"}})

    async def test_google_stream_eof_requires_finish_reason(self):
        raw = sse({"candidates": [{"content": {"parts": [{"text": "partial"}]}}]})
        fake = FakeTransport([HTTPResponse(200, {}, raw)])
        with self.assertRaises(LLMError) as caught:
            _ = [e async for e in GoogleProvider("fixture-key", transport=fake).stream(request(), model("google"))]
        self.assertEqual(caught.exception.code, "protocol")

    async def test_stream_error_after_text_never_falls_back(self):
        text = sse({"choices": [{"index": 0, "delta": {"content": "partial"}, "finish_reason": None}]})
        fake = FakeTransport([HTTPResponse(200, {}, text + sse({"error": {"message": "private synthetic detail"}})), response()])
        with self.assertRaises(LLMError) as caught:
            _ = [e async for e in client(fake, policy={"retry_ambiguous": True}).stream(request())]
        self.assertEqual(caught.exception.code, "unavailable")
        self.assertEqual(len(fake.calls), 1)
        self.assertNotIn("private", str(caught.exception))

    async def test_refusal_delta_is_semantic_and_never_replayed(self):
        refusal = sse({"choices": [{"index": 0, "delta": {"refusal": "Cannot answer"}, "finish_reason": None}]})
        fake = FakeTransport([HTTPResponse(200, {}, refusal + sse({"error": {"message": "private synthetic detail"}})), response()])
        events = []
        with self.assertRaises(LLMError):
            async for event in client(fake, policy={"retry_ambiguous": True}).stream(request()):
                events.append(event)
        self.assertEqual([e["text"] for e in events if e["type"] == "text_delta"], ["Cannot answer"])
        self.assertEqual(len(fake.calls), 1)

    async def test_refusal_stream_matches_terminal_text(self):
        raw = b"".join([sse({"choices": [{"index": 0, "delta": {"refusal": "Cannot answer"}, "finish_reason": None}]}),
            sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}), sse("[DONE]")])
        events = [event async for event in client(FakeTransport([HTTPResponse(200, {}, raw)])).stream(request())]
        self.assertEqual(events[-1]["response"]["text"], "Cannot answer")
        self.assertEqual(events[-1]["response"]["finish_reason"], "refusal")

    async def test_stream_cancellation_closes_upstream(self):
        entered = asyncio.Event()
        async def body():
            entered.set()
            await asyncio.sleep(60)
            yield b"unused"
        fake = FakeTransport([HTTPResponse(200, {}, body())])
        async def consume():
            return [e async for e in client(fake).stream(request())]
        task = asyncio.create_task(consume())
        await entered.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(fake.closed, 1)

    async def test_injected_malformed_normalized_response_rejected(self):
        valid = parse_response(request(), model(), envelope())
        class Adapter:
            async def complete(self, request, model, *, deadline):
                return self.result
        adapter = Adapter()
        instance = LLMClient([model()], {"allowed_providers": ["openai"], "routes": {"*": ["fixture"]}}, {"openai": adapter})
        for change in ({"cost_nanos": -1}, {"cost_nanos": 0.5}, {"cost_nanos": 0}, {"request_id": "other"},
                       {"provider": "google"}, {"model": False}, {"usage": {"input_tokens": True}},
                       {"text": "x" * (1024 * 1024 + 1)}, {"secret_body": "should never be accepted"}):
            adapter.result = {**valid, **change}
            with self.subTest(change=list(change)), self.assertRaises(LLMError) as caught:
                await instance.complete(request())
            self.assertEqual(caught.exception.code, "protocol")
            self.assertTrue(caught.exception.request_may_have_executed)

    async def test_injected_stream_shape_order_and_terminal_checked(self):
        valid = parse_response(request(), model(), envelope())
        class Adapter:
            async def complete(self, request, model, *, deadline):
                return valid
            async def stream(self, request, model, *, deadline):
                for event in self.events:
                    yield event
        adapter = Adapter()
        instance = LLMClient([model()], {"allowed_providers": ["openai"], "routes": {"*": ["fixture"]}}, {"openai": adapter})
        start = {"type": "start", "request_id": "fixture-request", "provider": "openai", "model": "fixture-model"}
        for events in ([{"type": "text_delta", "text": "bad"}], [start, start],
                       [start, {"type": "end", "response": valid}],
                       [start, {"type": "text_delta", "text": "Hello"}, {"type": "end", "response": {**valid, "cost_nanos": -1}}],
                       [start, {"type": "usage", "usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 9}}]):
            adapter.events = events
            with self.subTest(events=len(events)), self.assertRaises(LLMError):
                _ = [e async for e in instance.stream(request())]
