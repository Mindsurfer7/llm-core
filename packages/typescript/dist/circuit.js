import { LLMError } from './errors.js';
import { isInteger } from './validation.js';
/** Process-local breaker; one half-open probe per provider/model. */
export class CircuitBreaker {
    #states = new Map();
    #threshold;
    #cooldown;
    #max;
    #now;
    constructor(options = {}) {
        this.#threshold = options.failureThreshold ?? 3;
        this.#cooldown = options.cooldownMs ?? 30000;
        this.#max = options.maxEntries ?? 1024;
        this.#now = options.clock ?? Date.now;
        if (![this.#threshold, this.#cooldown, this.#max].every(x => isInteger(x, 1)))
            throw new LLMError('configuration');
    }
    acquire(key) {
        const s = this.#states.get(key);
        if (!s)
            return;
        if (s.until > this.#now() || s.probe)
            throw new LLMError('circuit_open', { retryable: true });
        if (s.failures >= this.#threshold)
            s.probe = true;
    }
    success(key) { this.#states.delete(key); }
    failure(key, error) {
        const old = this.#states.get(key);
        if (old)
            old.probe = false;
        if (!['unavailable', 'transport', 'timeout', 'protocol'].includes(error.code))
            return;
        if (!old && this.#states.size >= this.#max) {
            const first = this.#states.keys().next().value;
            if (first !== undefined)
                this.#states.delete(first);
        }
        const state = old ?? { failures: 0, until: 0, probe: false };
        state.failures++;
        if (state.failures >= this.#threshold)
            state.until = this.#now() + this.#cooldown;
        this.#states.set(key, state);
    }
    release(key) { const s = this.#states.get(key); if (s)
        s.probe = false; }
}
