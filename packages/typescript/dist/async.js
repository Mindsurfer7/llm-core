import { LLMError } from './errors.js';
export function abortError(signal, dispatched = true) {
    return signal?.reason instanceof LLMError ? new LLMError(signal.reason.code, { request_may_have_executed: dispatched })
        : new LLMError('cancelled', { request_may_have_executed: dispatched });
}
export function checkAbort(signal, dispatched = true) { if (signal?.aborted)
    throw abortError(signal, dispatched); }
export async function withSignal(work, signal, dispatched = true) {
    checkAbort(signal, dispatched);
    if (!signal)
        return work;
    let listener = () => { };
    try {
        return await Promise.race([work, new Promise((_, reject) => { listener = () => reject(abortError(signal, dispatched)); signal.addEventListener('abort', listener, { once: true }); if (signal.aborted)
                listener(); })]);
    }
    finally {
        signal.removeEventListener('abort', listener);
    }
}
export function deadline(timeoutMs, external) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(external?.reason instanceof LLMError ? external.reason : new LLMError('cancelled'));
    external?.addEventListener('abort', onAbort, { once: true });
    if (external?.aborted)
        onAbort();
    const timer = setTimeout(() => controller.abort(new LLMError('timeout')), timeoutMs);
    return { signal: controller.signal, close() { clearTimeout(timer); external?.removeEventListener('abort', onAbort); } };
}
export async function delay(ms, signal) {
    checkAbort(signal, false);
    let timer;
    try {
        await withSignal(new Promise(resolve => { timer = setTimeout(resolve, ms); }), signal, false);
    }
    finally {
        clearTimeout(timer);
    }
}
/** Best-effort teardown cannot extend an expired deadline or hang on a faulty injected iterator. */
export async function boundedCleanup(work, signal) {
    let pending;
    try {
        pending = Promise.resolve(work());
    }
    catch {
        return;
    }
    void pending.catch(() => { });
    if (signal?.aborted)
        return;
    let timer;
    try {
        await withSignal(Promise.race([pending.catch(() => { }), new Promise(resolve => { timer = setTimeout(resolve, 100); })]), signal);
    }
    catch { /* Teardown failure does not replace the original result. */ }
    finally {
        clearTimeout(timer);
    }
}
