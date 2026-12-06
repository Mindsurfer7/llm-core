export type ErrorCode = 'configuration' | 'invalid_request' | 'unsupported' | 'policy_denied' | 'context_length' | 'budget_exceeded' | 'circuit_open' | 'auth' | 'rate_limit' | 'unavailable' | 'timeout' | 'cancelled' | 'transport' | 'protocol' | 'schema' | 'refusal';
export declare class LLMError extends Error {
    readonly code: ErrorCode;
    readonly retryable: boolean;
    readonly request_may_have_executed: boolean;
    readonly retry_after_ms?: number;
    constructor(code: ErrorCode, options?: {
        retryable?: boolean;
        request_may_have_executed?: boolean;
        retry_after_ms?: number;
    });
    toJSON(): {
        retry_after_ms?: number;
        code: ErrorCode;
        message: string;
        retryable: boolean;
        request_may_have_executed: boolean;
    };
}
export { LLMError as ProviderError };
export declare function normalizeHttpError(status: number, retryAfterMs?: number | null): LLMError;
export declare function protocolError(code?: ErrorCode): LLMError;
export declare function safeError(value: unknown, dispatched?: boolean): LLMError;
