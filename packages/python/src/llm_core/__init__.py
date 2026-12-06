"""LLM Core v1: pure protocols plus opt-in, policy-bound execution."""
from .budgets import BudgetStore, InMemoryBudgetStore, MemoryBudgetStore, Reservation
from .circuit import CircuitBreaker
from .client import LLMClient, complete_sync
from .errors import LLMError, ProviderError, normalize_http_error
from .protocols import normalize_usage, parse_response, prepare_request
from .providers import (AnthropicAdapter, AnthropicProvider, GoogleAdapter,
                        GoogleProvider, OpenAIAdapter, OpenAICompatibleAdapter,
                        OpenAICompatibleProvider, OpenAIProvider, ProviderAdapter)
from .routing import estimate_cost, estimate_input_tokens, select_candidates
from .streaming import SSEDecoder, parse_sse, parse_sse_async
from .transport import AsyncTransport, HTTPResponse, HTTPXTransport, Transport
from .types import (Capability, Classification, LLMRequest, LLMResponse, Message,
                    Model, PreparedRequest, RoutingPolicy, Tool, ToolCall, Usage)

__version__ = "0.1.0"
__all__ = [
    "LLMClient", "LLMError", "ProviderError", "normalize_http_error", "select_candidates",
    "estimate_cost", "estimate_input_tokens", "prepare_request", "parse_response", "normalize_usage",
    "SSEDecoder", "parse_sse", "parse_sse_async", "complete_sync", "BudgetStore",
    "InMemoryBudgetStore", "MemoryBudgetStore", "Reservation", "CircuitBreaker",
    "HTTPResponse", "AsyncTransport", "Transport", "HTTPXTransport", "ProviderAdapter",
    "OpenAIProvider", "AnthropicProvider", "GoogleProvider", "OpenAICompatibleProvider",
    "OpenAIAdapter", "AnthropicAdapter", "GoogleAdapter", "OpenAICompatibleAdapter",
    "LLMRequest", "LLMResponse", "Model", "Message", "Tool", "ToolCall", "Usage",
    "RoutingPolicy", "PreparedRequest", "Capability", "Classification",
]
