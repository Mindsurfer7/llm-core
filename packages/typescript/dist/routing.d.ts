import type { Capability, LLMRequest, Model, RoutingPolicy } from './types.js';
export declare function inputTokenUpperBound(request: LLMRequest): number;
export declare function requiredCapabilities(request: LLMRequest, stream?: boolean): Capability[];
export declare function assertModelSupports(request: LLMRequest, model: Model, stream?: boolean): void;
export declare function selectCandidates(request: LLMRequest, models: readonly Model[], policy: RoutingPolicy): Model[];
export declare function estimateCost(model: Model, inputTokens: number | null, outputTokens: number | null): number | null;
export declare const estimateInputTokens: typeof inputTokenUpperBound;
