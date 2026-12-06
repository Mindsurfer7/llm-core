"""Public errors contain safe codes, never provider bodies or exception text."""
from functools import wraps
import math

_MESSAGES = {
    "configuration": "Invalid LLM configuration.",
    "invalid_request": "Invalid LLM request.",
    "unsupported": "The requested capability is unsupported.",
    "policy_denied": "The routing policy denies this request.",
    "context_length": "The request exceeds the configured context limit.",
    "budget_exceeded": "The request exceeds the available budget.",
    "circuit_open": "The provider circuit is temporarily open.",
    "auth": "Provider authentication was rejected.",
    "rate_limit": "The provider rate limit was reached.",
    "unavailable": "The provider is unavailable.",
    "timeout": "The total request deadline expired.",
    "cancelled": "The request was cancelled.",
    "transport": "The provider transport failed.",
    "protocol": "The provider response is invalid or incomplete.",
    "schema": "The provider result does not match the requested schema.",
    "refusal": "The provider refused the request.",
}


class LLMError(ValueError):
    def __init__(self, code: str, *, retryable: bool = False,
                 request_may_have_executed: bool = False,
                 retry_after_ms: int | None = None):
        self.code = code if type(code) is str and code in _MESSAGES else "protocol"
        self.message = _MESSAGES[self.code]
        self.retryable = retryable is True
        self.request_may_have_executed = request_may_have_executed is True
        self.retry_after_ms = (min(int(retry_after_ms), 86_400_000)
            if type(retry_after_ms) in (int, float) and (type(retry_after_ms) is int or math.isfinite(retry_after_ms))
            and retry_after_ms >= 0 and retry_after_ms == int(retry_after_ms) else None)
        super().__init__(self.message)

    def as_dict(self) -> dict:
        result = {"code": self.code, "message": self.message,
                  "retryable": self.retryable,
                  "request_may_have_executed": self.request_may_have_executed}
        if self.retry_after_ms is not None:
            result["retry_after_ms"] = self.retry_after_ms
        return result


ProviderError = LLMError


def safe_boundary(code, *, executed=False):
    """Turn malformed JSON/container edge cases into the public error contract."""
    def decorate(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            try:
                return fn(*args, **kwargs)
            except LLMError:
                raise
            except (TypeError, ValueError, KeyError, AttributeError, OverflowError, RecursionError, UnicodeError):
                raise LLMError(code, request_may_have_executed=executed) from None
        return wrapper
    return decorate


def normalize_http_error(status: int, retry_after_ms: int | None = None) -> LLMError:
    if type(status) not in (int, float) or not 100 <= status <= 599 or status != int(status):
        return LLMError("protocol", request_may_have_executed=True)
    if status in (401, 403):
        return LLMError("auth")
    if status == 429:
        return LLMError("rate_limit", retryable=True, retry_after_ms=retry_after_ms)
    if status >= 500:
        return LLMError("unavailable", retryable=True,
                        request_may_have_executed=True, retry_after_ms=retry_after_ms)
    if status == 400:
        return LLMError("invalid_request")
    return LLMError("protocol", request_may_have_executed=True)
