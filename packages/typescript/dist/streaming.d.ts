import { type SSEOptions } from './sse.js';
import type { LLMRequest, Model, StreamEvent } from './types.js';
/** Provider protocols are assembled only after a verified terminal event. */
export declare function parseProviderStream(request: LLMRequest, model: Model, chunks: AsyncIterable<Uint8Array>, options?: SSEOptions): AsyncGenerator<StreamEvent>;
