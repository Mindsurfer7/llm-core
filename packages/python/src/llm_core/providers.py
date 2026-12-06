"""Concrete single-attempt adapters; execution policy belongs to LLMClient."""
from __future__ import annotations

import asyncio
import inspect
import math
import re
import time

from .errors import LLMError, normalize_http_error
from .lifecycle import await_deadline, bounded_close
from .protocols import parse_response, prepare_request
from .streaming import ProviderStream, parse_sse_async
from .transport import HTTPResponse, HTTPXTransport, retry_after_ms


async def _chunks(body):
    if type(body) is bytes:
        yield body
    elif hasattr(body, "__aiter__"):
        async for chunk in body:
            if type(chunk) is not bytes:
                raise LLMError("protocol", request_may_have_executed=True)
            yield chunk
    else:
        raise LLMError("protocol", request_may_have_executed=True)


class ProviderAdapter:
    provider = ""

    def __init__(self, api_key: str, *, transport=None, clock=time.monotonic,
                 max_response_bytes=1_048_576, max_stream_bytes=8_388_608):
        if (type(api_key) is not str or not 1 <= len(api_key) <= 4096 or
                any(ord(c) < 33 or ord(c) > 126 for c in api_key) or not callable(clock)):
            raise LLMError("configuration")
        if (type(max_response_bytes) is not int or not 1 <= max_response_bytes <= 16_777_216 or
                type(max_stream_bytes) is not int or not 1 <= max_stream_bytes <= 67_108_864):
            raise LLMError("configuration")
        if self.provider == "openai_compatible" and transport is None:
            # Do not accept arbitrary endpoints without application-reviewed
            # DNS pinning, egress control and credential isolation.
            raise LLMError("configuration")
        self._api_key = api_key
        self.transport = transport if transport is not None else HTTPXTransport(self.provider, clock=clock)
        self.clock = clock
        self.max_response_bytes, self.max_stream_bytes = max_response_bytes, max_stream_bytes

    def _headers(self, stream):
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream" if stream else "application/json", "Accept-Encoding": "identity"}
        if self.provider == "anthropic":
            headers.update({"x-api-key": self._api_key, "anthropic-version": "2023-06-01"})
        elif self.provider == "google":
            headers["x-goog-api-key"] = self._api_key
        else:
            headers["Authorization"] = "Bearer " + self._api_key
        return headers

    async def _open(self, prepared, deadline, stream):
        if prepared["provider"] != self.provider:
            raise LLMError("configuration")
        result = self.transport.request(prepared, headers=self._headers(stream), deadline=deadline, stream=stream)
        if inspect.isawaitable(result):
            result = await result
        if not isinstance(result, HTTPResponse):
            raise LLMError("protocol", request_may_have_executed=True)
        return result

    def _check_response(self, response, *, stream=False):
        if response.status != 200:
            raise normalize_http_error(response.status, retry_after_ms(response.headers))
        if type(response.status) not in (int, float) or isinstance(response.status, bool):
            raise LLMError("protocol", request_may_have_executed=True)
        if not hasattr(response.headers, "items"):
            raise LLMError("protocol", request_may_have_executed=True)
        headers = {}
        for key, value in response.headers.items():
            if type(key) is not str or type(value) is not str:
                raise LLMError("protocol", request_may_have_executed=True)
            headers[key.lower()] = value.lower()
        if headers.get("content-encoding", "identity").strip() != "identity":
            raise LLMError("protocol", request_may_have_executed=True)
        expected = "text/event-stream" if stream else "application/json"
        if "content-type" in headers and headers["content-type"].split(";", 1)[0].strip() != expected:
            raise LLMError("protocol", request_may_have_executed=True)

    async def complete(self, request, model, *, deadline=None):
        prepared = prepare_request(request, model)
        deadline = self.clock() + 30 if deadline is None else deadline
        if type(deadline) not in (int, float) or not math.isfinite(deadline) or deadline <= self.clock():
            raise LLMError("timeout")
        response = None
        try:
            response = await await_deadline(self._open(prepared, deadline, False), deadline, clock=self.clock, executed=True,
                                            abandon_result=bounded_close)
            self._check_response(response)
            data = bytearray()
            chunks = _chunks(response.body)
            try:
                while True:
                    try:
                        chunk = await await_deadline(lambda: anext(chunks), deadline, clock=self.clock, executed=True)
                    except StopAsyncIteration:
                        break
                    data.extend(chunk)
                    if len(data) > self.max_response_bytes:
                        raise LLMError("protocol", request_may_have_executed=True)
            finally:
                await bounded_close(chunks)
            if self.clock() >= deadline:
                raise LLMError("timeout", request_may_have_executed=True)
            return parse_response(request, model, bytes(data))
        except asyncio.CancelledError:
            raise
        except LLMError:
            raise
        except TimeoutError:
            raise LLMError("timeout", retryable=True, request_may_have_executed=True) from None
        except Exception:
            raise LLMError("transport", retryable=True, request_may_have_executed=True) from None
        finally:
            if response is not None:
                await bounded_close(response)

    async def stream(self, request, model, *, deadline=None):
        prepared = prepare_request(request, model, stream=True)
        deadline = self.clock() + 30 if deadline is None else deadline
        if type(deadline) not in (int, float) or not math.isfinite(deadline) or deadline <= self.clock():
            raise LLMError("timeout")
        response = None

        async def bounded(awaitable):
            return await await_deadline(awaitable, deadline, clock=self.clock, executed=True)

        try:
            response = await await_deadline(self._open(prepared, deadline, True), deadline, clock=self.clock, executed=True,
                                            abandon_result=bounded_close)
            self._check_response(response, stream=True)
            accumulator = ProviderStream(request, model)
            yield {"type": "start", "request_id": request["id"], "provider": self.provider, "model": model["model"]}
            framed = parse_sse_async(_chunks(response.body), max_total_bytes=self.max_stream_bytes,
                                     max_event_bytes=min(self.max_response_bytes, 1_048_576))
            try:
                while True:
                    try:
                        raw = await bounded(lambda: anext(framed))
                    except StopAsyncIteration:
                        break
                    for event in accumulator.accept(raw):
                        if self.clock() >= deadline:
                            raise LLMError("timeout", request_may_have_executed=True)
                        yield event
            finally:
                await bounded_close(framed)
            result = accumulator.response()
            yield {"type": "end", "response": result}
        except asyncio.CancelledError:
            raise
        except LLMError:
            raise
        except TimeoutError:
            raise LLMError("timeout", retryable=True, request_may_have_executed=True) from None
        except Exception:
            raise LLMError("transport", retryable=True, request_may_have_executed=True) from None
        finally:
            if response is not None:
                await bounded_close(response)


class OpenAIProvider(ProviderAdapter):
    provider = "openai"


class AnthropicProvider(ProviderAdapter):
    provider = "anthropic"


class GoogleProvider(ProviderAdapter):
    provider = "google"


class OpenAICompatibleProvider(ProviderAdapter):
    provider = "openai_compatible"


OpenAIAdapter = OpenAIProvider
AnthropicAdapter = AnthropicProvider
GoogleAdapter = GoogleProvider
OpenAICompatibleAdapter = OpenAICompatibleProvider
