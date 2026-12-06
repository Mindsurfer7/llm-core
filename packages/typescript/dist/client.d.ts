import { CircuitBreaker } from './circuit.js';
import type { Model, RoutingPolicy, Provider, ProviderAdapter, BudgetStore, Observer, LLMRequest, LLMResponse, RequestOptions, StreamEvent } from './types.js';
export interface ClientOptions {
    models: readonly Model[];
    policy: RoutingPolicy;
    adapters: readonly ProviderAdapter[] | Partial<Record<Provider, ProviderAdapter>>;
    budget?: BudgetStore;
    observer?: Observer;
    circuitBreaker?: CircuitBreaker;
    clock?: () => number;
    maxConcurrency?: number;
    maxQueued?: number;
}
export declare class LLMClient {
    #private;
    constructor(options: ClientOptions);
    complete(value: LLMRequest, options?: RequestOptions): Promise<LLMResponse>;
    stream(value: LLMRequest, options?: RequestOptions): AsyncGenerator<StreamEvent>;
}
