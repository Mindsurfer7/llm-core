import { abortError, checkAbort } from './async.js';
import { LLMError } from './errors.js';
import { isInteger } from './validation.js';
/** A bounded FIFO admission queue; cancellation never consumes a permit. */
export class Semaphore {
    limit;
    maxQueued;
    #active = 0;
    #queue = [];
    constructor(limit, maxQueued = 1024) {
        this.limit = limit;
        this.maxQueued = maxQueued;
        if (!isInteger(limit, 1) || limit > 4096 || !isInteger(maxQueued, 1) || maxQueued > 100000)
            throw new LLMError('configuration');
    }
    #permit() {
        this.#active++;
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            this.#active--;
            while (this.#queue.length && this.#active < this.limit) {
                const waiter = this.#queue.shift();
                waiter.signal.removeEventListener('abort', waiter.abort);
                if (waiter.signal.aborted) {
                    waiter.reject(abortError(waiter.signal, false));
                    continue;
                }
                waiter.resolve(this.#permit());
            }
        };
    }
    acquire(signal) {
        checkAbort(signal, false);
        if (this.#active < this.limit)
            return Promise.resolve(this.#permit());
        if (this.#queue.length >= this.maxQueued)
            throw new LLMError('unavailable');
        return new Promise((resolve, reject) => {
            const waiter = { signal, resolve, reject, abort: () => {
                    const index = this.#queue.indexOf(waiter);
                    if (index >= 0)
                        this.#queue.splice(index, 1);
                    reject(abortError(signal, false));
                } };
            this.#queue.push(waiter);
            signal.addEventListener('abort', waiter.abort, { once: true });
            if (signal.aborted)
                waiter.abort();
        });
    }
}
