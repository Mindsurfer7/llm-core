import { parseJson } from './json.js';
import { LLMError, normalizeHttpError, protocolError, safeError } from './errors.js';
import { deadline, checkAbort, withSignal, boundedCleanup } from './async.js';
import { prepareRequest, parseResponse } from './protocol.js';
import { parseProviderStream } from './streaming.js';
import { isInteger } from './validation.js';
const origins = { openai: 'https://api.openai.com', anthropic: 'https://api.anthropic.com', google: 'https://generativelanguage.googleapis.com', openai_compatible: 'https://api.openai.com' };
/** Fixed, public vendor origins only. Custom network policy belongs to an injected transport. */
export class FetchTransport {
    async request(input) {
        let url;
        try {
            url = new URL(input.url);
        }
        catch {
            throw new LLMError('configuration');
        }
        if (!Object.values(origins).includes(url.origin) || url.protocol !== 'https:' || url.username || url.password || url.hash)
            throw new LLMError('configuration');
        return fetch(input.url, { method: 'POST', headers: input.headers, body: input.body, signal: input.signal, redirect: 'error', credentials: 'omit' });
    }
}
export class HTTPProviderAdapter {
    provider;
    #key;
    #transport;
    #origin;
    #timeout;
    #cap;
    #frameCap;
    #idle;
    constructor(provider, options) {
        if (!Object.hasOwn(origins, provider) || !options || typeof options.apiKey !== 'string' || !options.apiKey || options.apiKey.length > 8192 || /[\r\n\x00]/u.test(options.apiKey))
            throw new LLMError('configuration');
        this.provider = provider;
        this.#key = options.apiKey;
        this.#transport = options.transport ?? new FetchTransport();
        if (typeof this.#transport.request !== 'function')
            throw new LLMError('configuration');
        let url;
        try {
            url = new URL(options.baseUrl ?? origins[provider]);
        }
        catch {
            throw new LLMError('configuration');
        }
        if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !(url.protocol === 'https:' || (options.transport && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
            throw new LLMError('configuration');
        if (!options.transport && url.origin !== origins[provider])
            throw new LLMError('configuration');
        if (provider !== 'openai_compatible' && url.origin !== origins[provider])
            throw new LLMError('configuration');
        this.#origin = url.origin;
        this.#timeout = options.timeoutMs ?? 30000;
        this.#cap = options.maxResponseBytes ?? 8_000_000;
        this.#frameCap = options.maxFrameBytes ?? 262144;
        this.#idle = options.idleTimeoutMs ?? 30000;
        if (![this.#timeout, this.#cap, this.#frameCap, this.#idle].every(x => isInteger(x, 1)) || this.#timeout > 2_147_483_647 || this.#idle > 2_147_483_647 || this.#cap > 64_000_000 || this.#frameCap > this.#cap)
            throw new LLMError('configuration');
    }
    #headers(stream) {
        const auth = this.provider === 'anthropic' ? { 'x-api-key': this.#key, 'anthropic-version': '2023-06-01' } : this.provider === 'google' ? { 'x-goog-api-key': this.#key } : { authorization: 'Bearer ' + this.#key };
        return { ...auth, 'content-type': 'application/json', accept: stream ? 'text/event-stream, application/json' : 'application/json' };
    }
    async #dispatch(request, model, stream, signal) {
        if (model.provider !== this.provider)
            throw new LLMError('configuration');
        const prepared = prepareRequest(request, model, { stream });
        checkAbort(signal, false);
        let response;
        try {
            const pending = this.#transport.request({ url: this.#origin + prepared.path, headers: this.#headers(stream), body: JSON.stringify(prepared.body), signal });
            // A non-cooperative injected transport cannot turn a deadline into leaked body data.
            void pending.then(r => { if (signal.aborted)
                void r.body?.cancel().catch(() => { }); }, () => { });
            response = await withSignal(pending, signal);
        }
        catch (error) {
            checkAbort(signal);
            throw safeError(error);
        }
        if (!(response instanceof Response))
            throw protocolError();
        if (response.redirected) {
            await boundedCleanup(() => response.body?.cancel(), signal);
            throw protocolError();
        }
        if (!response.ok) {
            const value = response.headers.get('retry-after');
            let delay;
            if (value) {
                const n = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
                if (Number.isFinite(n) && n >= 0)
                    delay = Math.min(Math.ceil(n), 86400000);
            }
            await boundedCleanup(() => response.body?.cancel(), signal);
            throw normalizeHttpError(response.status, delay);
        }
        return response;
    }
    async *#chunks(response, signal) {
        if (!response.body)
            throw protocolError();
        const declared = response.headers.get('content-length');
        if (declared && (!/^\d+$/.test(declared) || Number(declared) > this.#cap)) {
            await boundedCleanup(() => response.body?.cancel(), signal);
            throw protocolError();
        }
        const reader = response.body.getReader();
        let total = 0;
        try {
            for (;;) {
                checkAbort(signal);
                const next = await withSignal(reader.read(), signal);
                if (next.done)
                    break;
                total += next.value.byteLength;
                if (total > this.#cap)
                    throw protocolError();
                yield next.value;
            }
        }
        catch (error) {
            checkAbort(signal);
            throw safeError(error);
        }
        finally {
            await boundedCleanup(() => reader.cancel(), signal);
            reader.releaseLock();
        }
    }
    async #json(response, signal) {
        if (!/^application\/(?:[\w.-]+\+)?json(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
            await boundedCleanup(() => response.body?.cancel(), signal);
            throw protocolError();
        }
        const parts = [];
        for await (const chunk of this.#chunks(response, signal))
            parts.push(chunk);
        try {
            return parseJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
        }
        catch {
            throw protocolError();
        }
    }
    async complete(request, model, options = {}) {
        const scope = deadline(this.#timeout, options.signal);
        try {
            const response = await this.#dispatch(request, model, false, scope.signal);
            return parseResponse(request, model, await this.#json(response, scope.signal));
        }
        finally {
            scope.close();
        }
    }
    async *stream(request, model, options = {}) {
        const scope = deadline(this.#timeout, options.signal);
        let response;
        try {
            response = await this.#dispatch(request, model, true, scope.signal);
            yield { type: 'start', request_id: request.id, provider: this.provider, model: model.model };
            if ((response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')) {
                yield* parseProviderStream(request, model, this.#chunks(response, scope.signal), { signal: scope.signal, max_frame_bytes: this.#frameCap, max_total_bytes: this.#cap, idle_timeout_ms: this.#idle });
            }
            else {
                const result = parseResponse(request, model, await this.#json(response, scope.signal));
                if (result.text)
                    yield { type: 'text_delta', text: result.text };
                for (const [index, call] of result.tool_calls.entries())
                    yield { type: 'tool_call_delta', index, id: call.id, name: call.name, arguments_delta: JSON.stringify(call.arguments) };
                yield { type: 'usage', usage: result.usage };
                yield { type: 'end', response: result };
            }
        }
        finally {
            if (response?.body && !response.body.locked)
                await boundedCleanup(() => response.body.cancel(), scope.signal);
            scope.close();
        }
    }
}
export class OpenAIAdapter extends HTTPProviderAdapter {
    constructor(options) { super('openai', options); }
}
export class AnthropicAdapter extends HTTPProviderAdapter {
    constructor(options) { super('anthropic', options); }
}
export class GoogleAdapter extends HTTPProviderAdapter {
    constructor(options) { super('google', options); }
}
export class OpenAICompatibleAdapter extends HTTPProviderAdapter {
    constructor(options) { super('openai_compatible', options); }
}
