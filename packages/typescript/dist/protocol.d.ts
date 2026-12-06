import type { LLMRequest, Model, PreparedRequest, ToolCall, Usage, LLMResponse, FinishReason } from './types.js';
export declare function prepareRequest(request: LLMRequest, model: Model, options?: {
    stream?: boolean;
}): PreparedRequest;
export declare const unknownUsage: () => Usage;
export declare function normalizeUsage(provider: Model['provider'], raw: unknown): Usage;
export declare function finalizeResponse(request: LLMRequest, model: Model, values: {
    model: string | null;
    text: string;
    tool_calls: ToolCall[];
    finish_reason: FinishReason;
    usage: Usage;
}): LLMResponse;
export declare function parseResponse(request: LLMRequest, model: Model, body: unknown): LLMResponse;
