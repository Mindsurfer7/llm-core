"""No-redirect fixed-origin HTTPX transport; custom origins require injection."""
from __future__ import annotations

import asyncio
import inspect
import time
from collections.abc import AsyncIterable, Mapping
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from typing import Protocol

import httpx

from .errors import LLMError

ORIGINS = {"openai": "https://api.openai.com", "anthropic": "https://api.anthropic.com",
           "google": "https://generativelanguage.googleapis.com"}


@dataclass(slots=True)
class HTTPResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes | AsyncIterable[bytes]
    close: object = field(default=None, repr=False)

    async def aclose(self):
        if self.close is not None:
            callback, self.close = self.close, None
            result = callback()
            if inspect.isawaitable(result):
                await result


class AsyncTransport(Protocol):
    async def request(self, prepared: dict, *, headers: Mapping[str, str],
                      deadline: float, stream: bool) -> HTTPResponse: ...


Transport = AsyncTransport


def retry_after_ms(headers, *, wall_clock=time.time):
    if not isinstance(headers, Mapping):
        return None
    values = [value for key, value in headers.items() if type(key) is str and key.lower() == "retry-after"]
    if len(values) != 1 or type(values[0]) is not str or len(values[0]) > 128:
        return None
    value = values[0].strip()
    try:
        if value.isdecimal() and len(value) <= 10:
            return min(int(value) * 1000, 86_400_000)
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:
            return None
        return min(86_400_000, max(0, int((date.timestamp() - wall_clock()) * 1000)))
    except (ValueError, OverflowError, TypeError):
        return None


class HTTPXTransport:
    """Official HTTPS origins only. Environment proxy/auth is never inherited.

    The caller supplies a deadline and must consume/close HTTPResponse. HTTPX is
    configured for zero retries. The provider adapter enforces total time across
    body consumption, and caps bytes before JSON or SSE parsing.
    """
    def __init__(self, provider: str, *, clock=time.monotonic):
        if provider not in ORIGINS or not callable(clock):
            raise LLMError("configuration")
        self.provider, self.origin, self.clock = provider, ORIGINS[provider], clock

    async def request(self, prepared, *, headers, deadline, stream=False):
        if prepared.get("provider") != self.provider:
            raise LLMError("configuration")
        remaining = deadline - self.clock()
        if remaining <= 0:
            raise LLMError("timeout")
        path = prepared.get("path")
        if (type(path) is not str or not path.startswith("/v1") or "#" in path or
                "\\" in path or "\r" in path or "\n" in path or path.startswith("//")):
            raise LLMError("configuration")
        client = httpx.AsyncClient(follow_redirects=False, trust_env=False,
                                  timeout=httpx.Timeout(remaining, connect=min(remaining, 10)),
                                  transport=httpx.AsyncHTTPTransport(retries=0))
        response = None
        try:
            async with asyncio.timeout(remaining):
                response = await client.send(client.build_request("POST", self.origin + path,
                    json=prepared["body"], headers=dict(headers)), stream=True)
        except asyncio.CancelledError:
            await client.aclose()
            raise
        except (TimeoutError, httpx.TimeoutException):
            await client.aclose()
            raise LLMError("timeout", retryable=True, request_may_have_executed=True) from None
        except httpx.ConnectError:
            await client.aclose()
            raise LLMError("transport", retryable=True, request_may_have_executed=False) from None
        except Exception:
            await client.aclose()
            raise LLMError("transport", retryable=True, request_may_have_executed=True) from None

        async def close():
            try:
                await response.aclose()
            finally:
                await client.aclose()
        return HTTPResponse(response.status_code, dict(response.headers), response.aiter_bytes(), close)
