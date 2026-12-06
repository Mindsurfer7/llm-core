import { createHash } from 'node:crypto';
import { LLMError, protocolError, safeError } from './errors.js';
import { checkAbort, deadline, delay, withSignal, boundedCleanup } from './async.js';
import { CircuitBreaker } from './circuit.js';
import { Semaphore } from './semaphore.js';
import { selectCandidates, estimateCost, inputTokenUpperBound } from './routing.js';
import { prepareRequest } from './protocol.js';
import { verifyResponse, StreamValidator } from './response-validation.js';
import { validateModel, validatePolicy, validateRequest, isInteger } from './validation.js';
function clone(value) { return structuredClone(value); }
export class LLMClient {
    #models;
    #policy;
    #adapters = new Map();
    #budget;
    #semaphore;
    #observer;
    #circuit;
    #clock;
    constructor(options) {
        if (!options || !Array.isArray(options.models))
            throw new LLMError('configuration');
        options.models.forEach(validateModel);
        validatePolicy(options.policy, options.models);
        if (options.budget && (typeof options.budget.reserve !== 'function' || typeof options.budget.settle !== 'function'))
            throw new LLMError('configuration');
        this.#models = clone([...options.models]);
        this.#policy = clone(options.policy);
        this.#budget = options.budget;
        this.#observer = options.observer;
        this.#clock = options.clock ?? Date.now;
        this.#semaphore = new Semaphore(options.maxConcurrency ?? 16, options.maxQueued ?? 1024);
        this.#circuit = options.circuitBreaker ?? new CircuitBreaker({ clock: this.#clock });
        if (!options.adapters || typeof options.adapters !== 'object')
            throw new LLMError('configuration');
        for (const adapter of Array.isArray(options.adapters) ? options.adapters : Object.values(options.adapters)) {
            if (!adapter || this.#adapters.has(adapter.provider) || typeof adapter.complete !== 'function' || typeof adapter.stream !== 'function')
                throw new LLMError('configuration');
            this.#adapters.set(adapter.provider, adapter);
        }
        for (const model of this.#models)
            if (model.enabled !== false && !this.#adapters.has(model.provider))
                throw new LLMError('configuration');
    }
    #observe(data) {
        if (!this.#observer)
            return;
        try {
            const metadata = Object.freeze({ ...data, ...(data.usage ? { usage: Object.freeze({ ...data.usage }) } : {}) });
            void Promise.resolve(this.#observer(metadata)).catch(() => { });
        }
        catch { /* Observability never controls inference or billing. */ }
    }
    async #reserve(request, model, attempt, signal) {
        checkAbort(signal, false);
        if (!this.#budget)
            return undefined;
        const amount = estimateCost(model, inputTokenUpperBound(request), request.max_output_tokens);
        let pending;
        try {
            pending = Promise.resolve(this.#budget.reserve(request.project_id, createHash('sha256').update(request.id + ':' + attempt).digest('hex'), amount));
        }
        catch (error) {
            if (error instanceof LLMError)
                throw error;
            throw new LLMError('configuration');
        }
        // A reservation completing after cancellation was never dispatched: release it.
        void pending.then(r => { if (signal.aborted)
            void this.#budget.settle(r, null, false).catch(() => { }); }, () => { });
        return withSignal(pending, signal, false);
    }
    async #settle(reservation, cost, executed, signal) {
        if (!reservation)
            return;
        // Once initiated, settlement survives cancellation; the ledger holds liability until it finishes.
        let pending;
        try {
            pending = Promise.resolve(this.#budget.settle(reservation, cost, executed)).catch(() => { throw new LLMError('configuration', { request_may_have_executed: executed }); });
        }
        catch {
            throw new LLMError('configuration', { request_may_have_executed: executed });
        }
        void pending.catch(() => { });
        await withSignal(pending, signal, executed);
    }
    #canRetry(error, attempt, semantic, signal) {
        return !semantic && !signal.aborted && attempt < (this.#policy.max_attempts ?? 1) && error.retryable &&
            (!error.request_may_have_executed || this.#policy.retry_ambiguous === true) && !['auth', 'invalid_request', 'configuration', 'policy_denied', 'cancelled'].includes(error.code);
    }
    async complete(value, options = {}) {
        validateRequest(value);
        const request = clone(value), scope = deadline(this.#policy.timeout_ms ?? 30000, options.signal), started = this.#clock();
        let release;
        try {
            release = await this.#semaphore.acquire(scope.signal);
            checkAbort(scope.signal, false);
            const candidates = selectCandidates(request, this.#models, this.#policy);
            let last;
            for (let attempt = 1; attempt <= (this.#policy.max_attempts ?? 1); attempt++) {
                const model = candidates[Math.min(attempt - 1, candidates.length - 1)], adapter = this.#adapters.get(model.provider);
                const key = JSON.stringify([model.provider, model.id]);
                let reservation, dispatched = false, settled = false, acquired = false;
                const metadata = { request_id: request.id, project_id: request.project_id, task: request.task, provider: model.provider, model: model.id, attempt };
                try {
                    checkAbort(scope.signal, false);
                    prepareRequest(request, model);
                    this.#circuit.acquire(key);
                    acquired = true;
                    reservation = await this.#reserve(request, model, attempt, scope.signal);
                    checkAbort(scope.signal, false);
                    this.#observe({ ...metadata, event: 'attempt_started', elapsed_ms: this.#clock() - started });
                    dispatched = true;
                    const response = verifyResponse(request, model, await withSignal(adapter.complete(request, model, { signal: scope.signal }), scope.signal));
                    settled = true;
                    await this.#settle(reservation, response.cost_nanos, true, scope.signal);
                    this.#circuit.success(key);
                    response.attempts = attempt;
                    this.#observe({ ...metadata, event: 'attempt_succeeded', elapsed_ms: this.#clock() - started, usage: response.usage, cost_nanos: response.cost_nanos, uncertain: response.cost_nanos === null });
                    return response;
                }
                catch (error) {
                    const failure = safeError(error, dispatched);
                    last = failure;
                    if (!settled) {
                        settled = true;
                        await this.#settle(reservation, null, dispatched && failure.request_may_have_executed, scope.signal);
                    }
                    if (acquired)
                        this.#circuit.failure(key, failure);
                    this.#observe({ ...metadata, event: 'attempt_failed', elapsed_ms: this.#clock() - started, code: failure.code, uncertain: dispatched && failure.request_may_have_executed });
                    if (!this.#canRetry(failure, attempt, false, scope.signal))
                        throw failure;
                    const limit = this.#policy.max_retry_delay_ms ?? 1000;
                    if (failure.retry_after_ms !== undefined && failure.retry_after_ms > limit)
                        throw failure;
                    await delay(failure.retry_after_ms ?? Math.min(100 * 2 ** (attempt - 1), limit), scope.signal);
                }
                finally {
                    if (acquired)
                        this.#circuit.release(key);
                    if (!settled) {
                        settled = true;
                        await boundedCleanup(() => this.#settle(reservation, null, dispatched), scope.signal);
                    }
                }
            }
            throw last ?? new LLMError('unavailable');
        }
        finally {
            release?.();
            scope.close();
        }
    }
    async *stream(value, options = {}) {
        validateRequest(value);
        const request = clone(value);
        request.required_capabilities = [...new Set([...(request.required_capabilities ?? []), 'streaming'])];
        const scope = deadline(this.#policy.timeout_ms ?? 30000, options.signal), started = this.#clock();
        let release;
        try {
            release = await this.#semaphore.acquire(scope.signal);
            checkAbort(scope.signal, false);
            const candidates = selectCandidates(request, this.#models, this.#policy);
            let last;
            for (let attempt = 1; attempt <= (this.#policy.max_attempts ?? 1); attempt++) {
                const model = candidates[Math.min(attempt - 1, candidates.length - 1)], adapter = this.#adapters.get(model.provider);
                const key = JSON.stringify([model.provider, model.id]);
                let reservation, dispatched = false, settled = false, semantic = false, acquired = false;
                let iterator, terminal;
                const validator = new StreamValidator(request, model);
                const metadata = { request_id: request.id, project_id: request.project_id, task: request.task, provider: model.provider, model: model.id, attempt };
                try {
                    checkAbort(scope.signal, false);
                    prepareRequest(request, model, { stream: true });
                    this.#circuit.acquire(key);
                    acquired = true;
                    reservation = await this.#reserve(request, model, attempt, scope.signal);
                    checkAbort(scope.signal, false);
                    dispatched = true;
                    this.#observe({ ...metadata, event: 'attempt_started', elapsed_ms: this.#clock() - started });
                    iterator = adapter.stream(request, model, { signal: scope.signal })[Symbol.asyncIterator]();
                    for (;;) {
                        const next = await withSignal(Promise.resolve(iterator.next()), scope.signal);
                        if (next.done)
                            break;
                        const event = validator.accept(next.value);
                        if (terminal)
                            throw protocolError();
                        if (event.type === 'end') {
                            terminal = event.response;
                            continue;
                        }
                        if (event.type === 'text_delta' || event.type === 'tool_call_delta')
                            semantic = true;
                        yield event;
                        checkAbort(scope.signal);
                    }
                    if (!terminal)
                        throw protocolError();
                    settled = true;
                    await this.#settle(reservation, terminal.cost_nanos, true, scope.signal);
                    this.#circuit.success(key);
                    terminal.attempts = attempt;
                    this.#observe({ ...metadata, event: 'attempt_succeeded', elapsed_ms: this.#clock() - started, usage: terminal.usage, cost_nanos: terminal.cost_nanos, uncertain: terminal.cost_nanos === null });
                    yield { type: 'end', response: terminal };
                    return;
                }
                catch (error) {
                    const failure = safeError(error, dispatched);
                    last = failure;
                    if (!settled) {
                        settled = true;
                        await this.#settle(reservation, null, dispatched && (semantic || failure.request_may_have_executed), scope.signal);
                    }
                    if (acquired)
                        this.#circuit.failure(key, failure);
                    this.#observe({ ...metadata, event: 'attempt_failed', elapsed_ms: this.#clock() - started, code: failure.code, uncertain: dispatched && (semantic || failure.request_may_have_executed) });
                    if (!this.#canRetry(failure, attempt, semantic, scope.signal))
                        throw failure;
                    const limit = this.#policy.max_retry_delay_ms ?? 1000;
                    if (failure.retry_after_ms !== undefined && failure.retry_after_ms > limit)
                        throw failure;
                    await delay(failure.retry_after_ms ?? Math.min(100 * 2 ** (attempt - 1), limit), scope.signal);
                }
                finally {
                    if (iterator?.return)
                        await boundedCleanup(() => iterator.return(), scope.signal);
                    if (acquired)
                        this.#circuit.release(key);
                    if (!settled) {
                        settled = true;
                        await boundedCleanup(() => this.#settle(reservation, null, dispatched), scope.signal);
                    }
                }
            }
            throw last ?? new LLMError('unavailable');
        }
        finally {
            release?.();
            scope.close();
        }
    }
}
