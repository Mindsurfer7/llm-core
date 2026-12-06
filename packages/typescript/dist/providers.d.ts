import type { Provider, ProviderAdapter, ProviderTransport, LLMRequest, LLMResponse, Model, RequestOptions, StreamEvent } from './types.js';
export interface AdapterOptions {
    apiKey: string;
    transport?: ProviderTransport;
    baseUrl?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
    maxFrameBytes?: number;
    idleTimeoutMs?: number;
}
/** Fixed, public vendor origins only. Custom network policy belongs to an injected transport. */
export declare class FetchTransport implements ProviderTransport {
    request(input: Parameters<ProviderTransport['request']>[0]): Promise<Response>;
}
export declare class HTTPProviderAdapter implements ProviderAdapter {
    #private;
    readonly provider: Provider;
    constructor(provider: Provider, options: AdapterOptions);
    complete(request: LLMRequest, model: Model, options?: RequestOptions): Promise<LLMResponse>;
    stream(request: LLMRequest, model: Model, options?: RequestOptions): AsyncGenerator<StreamEvent>;
}
export declare class OpenAIAdapter extends HTTPProviderAdapter {
    constructor(options: AdapterOptions);
}
export declare class AnthropicAdapter extends HTTPProviderAdapter {
    constructor(options: AdapterOptions);
}
export declare class GoogleAdapter extends HTTPProviderAdapter {
    constructor(options: AdapterOptions);
}
export declare class OpenAICompatibleAdapter extends HTTPProviderAdapter {
    constructor(options: AdapterOptions);
}
