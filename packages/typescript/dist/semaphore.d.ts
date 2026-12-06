/** A bounded FIFO admission queue; cancellation never consumes a permit. */
export declare class Semaphore {
    #private;
    readonly limit: number;
    readonly maxQueued: number;
    constructor(limit: number, maxQueued?: number);
    acquire(signal: AbortSignal): Promise<() => void>;
}
