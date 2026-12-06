import type { LLMRequest, LLMResponse, Model, StreamEvent, Usage } from './types.js';
export declare function verifyUsage(value: unknown): Usage;
/** Enforce the normalized contract even when a caller supplies its own adapter. */
export declare function verifyResponse(request: LLMRequest, model: Model, value: unknown): LLMResponse;
export declare class StreamValidator {
    #private;
    readonly request: LLMRequest;
    readonly model: Model;
    constructor(request: LLMRequest, model: Model);
    accept(value: unknown): StreamEvent;
}
