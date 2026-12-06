import { LLMError } from './errors.js';
/** Process-local breaker; one half-open probe per provider/model. */
export declare class CircuitBreaker {
    #private;
    constructor(options?: {
        failureThreshold?: number;
        cooldownMs?: number;
        maxEntries?: number;
        clock?: () => number;
    });
    acquire(key: string): void;
    success(key: string): void;
    failure(key: string, error: LLMError): void;
    release(key: string): void;
}
