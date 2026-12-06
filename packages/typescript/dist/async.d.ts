import { LLMError } from './errors.js';
export declare function abortError(signal?: AbortSignal, dispatched?: boolean): LLMError;
export declare function checkAbort(signal?: AbortSignal, dispatched?: boolean): void;
export declare function withSignal<T>(work: Promise<T>, signal?: AbortSignal, dispatched?: boolean): Promise<T>;
export declare function deadline(timeoutMs: number, external?: AbortSignal): {
    signal: AbortSignal;
    close(): void;
};
export declare function delay(ms: number, signal: AbortSignal): Promise<void>;
/** Best-effort teardown cannot extend an expired deadline or hang on a faulty injected iterator. */
export declare function boundedCleanup(work: () => unknown | Promise<unknown>, signal?: AbortSignal): Promise<void>;
