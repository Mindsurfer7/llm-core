export type Provider = 'openai' | 'anthropic' | 'google' | 'openai_compatible';
export type Classification = 'public' | 'internal' | 'confidential' | 'secret';
export type Capability = 'tools' | 'json_schema' | 'streaming' | 'reasoning';
export type JSONObject = {
    [key: string]: JSONValue;
};
export type JSONValue = string | number | boolean | null | JSONValue[] | JSONObject;
export type JSONSchema = Record<string, unknown>;
export interface ToolCall {
    id: string;
    name: string;
    arguments: JSONObject;
    provider_data?: {
        google: {
            thought_signature: string;
        };
    };
}
export interface Tool {
    name: string;
    description?: string;
    parameters: JSONSchema;
}
export interface Message {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    tool_call_id?: string;
    tool_calls?: ToolCall[];
}
export interface LLMRequest {
    version: 1;
    id: string;
    project_id: string;
    task: string;
    messages: Message[];
    max_output_tokens: number;
    data_classification: Classification;
    model?: string;
    temperature?: number;
    response_schema?: JSONSchema;
    tools?: Tool[];
    tool_choice?: 'auto' | 'none' | 'required';
    reasoning?: 'low' | 'medium' | 'high';
    required_capabilities?: Capability[];
}
export interface Model {
    id: string;
    provider: Provider;
    model: string;
    capabilities: Capability[];
    context_window: number;
    max_output_tokens: number;
    allowed_classifications: Classification[];
    input_nanos_per_token: number;
    output_nanos_per_token: number;
    reasoning_levels?: string[];
    enabled?: boolean;
}
export interface RoutingPolicy {
    allowed_providers: string[];
    allowed_models?: string[];
    routes: Record<string, string[]>;
    max_attempts?: number;
    timeout_ms?: number;
    retry_ambiguous?: boolean;
    max_retry_delay_ms?: number;
}
export interface Usage {
    input_tokens: number | null;
    output_tokens: number | null;
    total_tokens: number | null;
}
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'refusal';
export interface LLMResponse {
    version: 1;
    request_id: string;
    provider: Provider;
    model: string | null;
    text: string;
    tool_calls: ToolCall[];
    finish_reason: FinishReason;
    usage: Usage;
    cost_nanos: number | null;
    json?: JSONValue;
    attempts: number;
}
export interface PreparedRequest {
    provider: Provider;
    path: string;
    body: Record<string, unknown>;
}
export type StreamEvent = {
    type: 'start';
    request_id: string;
    provider: Provider;
    model: string;
} | {
    type: 'text_delta';
    text: string;
} | {
    type: 'tool_call_delta';
    index: number;
    id?: string;
    name?: string;
    arguments_delta?: string;
} | {
    type: 'usage';
    usage: Usage;
} | {
    type: 'end';
    response: LLMResponse;
};
export interface RequestOptions {
    signal?: AbortSignal;
}
export interface ProviderAdapter {
    readonly provider: Provider;
    complete(request: LLMRequest, model: Model, options?: RequestOptions): Promise<LLMResponse>;
    stream(request: LLMRequest, model: Model, options?: RequestOptions): AsyncIterable<StreamEvent>;
}
/** An injected transport is trusted application infrastructure, never user input. */
export interface ProviderTransport {
    request(input: {
        url: string;
        headers: Readonly<Record<string, string>>;
        body: string;
        signal: AbortSignal;
    }): Promise<Response>;
}
export interface BudgetReservation {
    readonly id: string;
    readonly project_id: string;
    readonly amount_nanos: number;
}
export interface BudgetStore {
    reserve(project_id: string, request_id: string, amount_nanos: number): Promise<BudgetReservation>;
    settle(reservation: BudgetReservation, actual_cost_nanos: number | null, request_may_have_executed: boolean): Promise<void>;
}
export interface Observation {
    event: 'attempt_started' | 'attempt_succeeded' | 'attempt_failed';
    request_id: string;
    project_id: string;
    task: string;
    provider: Provider;
    model: string;
    attempt: number;
    elapsed_ms: number;
    code?: string;
    usage?: Usage;
    cost_nanos?: number | null;
    uncertain?: boolean;
}
export type Observer = (metadata: Readonly<Observation>) => void | Promise<void>;
export declare const PROVIDERS: readonly Provider[];
export declare const CLASSIFICATIONS: readonly Classification[];
export declare const CAPABILITIES: readonly Capability[];
