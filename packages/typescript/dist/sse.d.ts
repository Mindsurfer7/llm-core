export interface SSEFrame {
    event: string;
    data: string;
}
export interface SSEOptions {
    signal?: AbortSignal;
    max_frame_bytes?: number;
    max_total_bytes?: number;
    max_events?: number;
    idle_timeout_ms?: number;
}
/** Incremental SSE framing with linear scanning, bounded bytes and a separate protocol terminal check. */
export declare function parseSSE(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options?: SSEOptions): AsyncGenerator<SSEFrame>;
