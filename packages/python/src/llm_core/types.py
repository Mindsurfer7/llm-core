"""JSON-native public types; runtime validation is performed at every boundary."""
from typing import Literal, NotRequired, TypedDict

Provider = Literal["openai", "anthropic", "google", "openai_compatible"]
Classification = Literal["public", "internal", "confidential", "secret"]
Capability = Literal["tools", "json_schema", "streaming", "reasoning"]
Reasoning = Literal["low", "medium", "high"]


class GoogleContinuation(TypedDict):
    thought_signature: str


class ProviderData(TypedDict):
    google: GoogleContinuation


class ToolCall(TypedDict):
    id: str
    name: str
    arguments: dict
    provider_data: NotRequired[ProviderData]


class Tool(TypedDict):
    name: str
    parameters: dict
    description: NotRequired[str]


class Message(TypedDict):
    role: Literal["system", "user", "assistant", "tool"]
    content: str
    tool_calls: NotRequired[list[ToolCall]]
    tool_call_id: NotRequired[str]


class LLMRequest(TypedDict):
    version: Literal[1]
    id: str
    project_id: str
    task: str
    messages: list[Message]
    max_output_tokens: int
    data_classification: Classification
    model: NotRequired[str]
    temperature: NotRequired[float]
    response_schema: NotRequired[dict]
    tools: NotRequired[list[Tool]]
    tool_choice: NotRequired[Literal["auto", "none", "required"]]
    reasoning: NotRequired[Reasoning]
    required_capabilities: NotRequired[list[Capability]]


class Model(TypedDict):
    id: str
    provider: Provider
    model: str
    capabilities: list[Capability]
    context_window: int
    max_output_tokens: int
    allowed_classifications: list[Classification]
    input_nanos_per_token: int
    output_nanos_per_token: int
    enabled: NotRequired[bool]
    reasoning_levels: NotRequired[list[Reasoning]]


class RoutingPolicy(TypedDict):
    allowed_providers: list[Provider]
    routes: dict[str, list[str]]
    allowed_models: NotRequired[list[str]]
    max_attempts: NotRequired[int]
    timeout_ms: NotRequired[int]
    retry_ambiguous: NotRequired[bool]
    max_retry_delay_ms: NotRequired[int]


class Usage(TypedDict):
    input_tokens: int | None
    output_tokens: int | None
    total_tokens: int | None


class LLMResponse(TypedDict):
    version: Literal[1]
    request_id: str
    provider: Provider
    model: str | None
    text: str
    tool_calls: list[ToolCall]
    finish_reason: Literal["stop", "tool_calls", "length", "refusal"]
    usage: Usage
    cost_nanos: int | None
    attempts: int
    json: NotRequired[object]


class PreparedRequest(TypedDict):
    provider: Provider
    path: str
    body: dict
