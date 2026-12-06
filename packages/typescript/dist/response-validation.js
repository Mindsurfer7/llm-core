import { protocolError } from './errors.js';
import { parseJson } from './json.js';
import { finalizeResponse } from './protocol.js';
import { canonicalJson, isInteger, isObject, isString, jsonStringify, validateProviderData } from './validation.js';
function fields(value, required, optional = []) {
    if (!isObject(value) || required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)))
        throw protocolError();
}
function same(a, b) { return canonicalJson(a) === canonicalJson(b); }
export function verifyUsage(value) {
    fields(value, ['input_tokens', 'output_tokens', 'total_tokens']);
    for (const count of Object.values(value))
        if (count !== null && !isInteger(count))
            throw protocolError();
    const { input_tokens: input, output_tokens: output, total_tokens: total } = value;
    if (input !== null && output !== null && total !== null && Number(input) + Number(output) !== total)
        throw protocolError();
    return { input_tokens: input, output_tokens: output, total_tokens: total };
}
/** Enforce the normalized contract even when a caller supplies its own adapter. */
export function verifyResponse(request, model, value) {
    try {
        fields(value, ['version', 'request_id', 'provider', 'model', 'text', 'tool_calls', 'finish_reason', 'usage', 'cost_nanos', 'attempts'], ['json']);
        jsonStringify(value, 'protocol', 8_000_000);
        if (value.version !== 1 || value.request_id !== request.id || value.provider !== model.provider || typeof value.text !== 'string' ||
            !(value.model === null || isString(value.model)) || !Array.isArray(value.tool_calls) || !['stop', 'tool_calls', 'length', 'refusal'].includes(String(value.finish_reason)) ||
            !isInteger(value.attempts, 1) || value.attempts > 5 || !(value.cost_nanos === null || isInteger(value.cost_nanos)))
            throw protocolError();
        for (const call of value.tool_calls) {
            fields(call, ['id', 'name', 'arguments'], ['provider_data']);
            if (!isObject(call.arguments))
                throw protocolError();
            validateProviderData(call.provider_data);
            if (call.provider_data !== undefined && model.provider !== 'google')
                throw protocolError();
        }
        const response = finalizeResponse(request, model, {
            model: value.model, text: value.text, tool_calls: value.tool_calls,
            finish_reason: value.finish_reason, usage: verifyUsage(value.usage),
        });
        // Unknown cache pricing can suppress a cost; a supplied cost must match configured rates.
        if (value.cost_nanos !== null && value.cost_nanos !== response.cost_nanos)
            throw protocolError();
        if (Object.hasOwn(value, 'json') && (!Object.hasOwn(response, 'json') || !same(value.json, response.json)))
            throw protocolError();
        response.cost_nanos = value.cost_nanos;
        return response;
    }
    catch (error) {
        if (isObject(error) && (error.code === 'schema' || error.code === 'refusal'))
            throw error;
        throw protocolError();
    }
}
export class StreamValidator {
    request;
    model;
    #started = false;
    #ended = false;
    #events = 0;
    #bytes = 0;
    #text = [];
    #tools = new Map();
    constructor(request, model) {
        this.request = request;
        this.model = model;
    }
    accept(value) {
        if (++this.#events > 100000 || this.#ended || !isObject(value))
            throw protocolError();
        jsonStringify(value, 'protocol', 8_000_000);
        if (value.type === 'start') {
            fields(value, ['type', 'request_id', 'provider', 'model']);
            if (this.#started || value.request_id !== this.request.id || value.provider !== this.model.provider || value.model !== this.model.model)
                throw protocolError();
            this.#started = true;
        }
        else {
            if (!this.#started)
                throw protocolError();
            if (value.type === 'text_delta') {
                fields(value, ['type', 'text']);
                if (typeof value.text !== 'string')
                    throw protocolError();
                this.#text.push(value.text);
                this.#bytes += Buffer.byteLength(value.text);
            }
            else if (value.type === 'tool_call_delta') {
                fields(value, ['type', 'index'], ['id', 'name', 'arguments_delta']);
                if (!isInteger(value.index) || value.index >= 64)
                    throw protocolError();
                const tool = this.#tools.get(value.index) ?? { name: '', arguments: '' };
                for (const key of ['id', 'name', 'arguments_delta'])
                    if (value[key] !== undefined) {
                        if (typeof value[key] !== 'string')
                            throw protocolError();
                        this.#bytes += Buffer.byteLength(value[key]);
                    }
                if (value.id !== undefined) {
                    if (!isString(value.id) || tool.id !== undefined && tool.id !== value.id)
                        throw protocolError();
                    tool.id = value.id;
                }
                if (value.name !== undefined)
                    tool.name += value.name;
                if (value.arguments_delta !== undefined)
                    tool.arguments += value.arguments_delta;
                if (tool.name.length > 64 || Buffer.byteLength(tool.arguments) > 262144)
                    throw protocolError();
                this.#tools.set(value.index, tool);
            }
            else if (value.type === 'usage') {
                fields(value, ['type', 'usage']);
                verifyUsage(value.usage);
            }
            else if (value.type === 'end') {
                fields(value, ['type', 'response']);
                const response = verifyResponse(this.request, this.model, value.response);
                if (response.text !== this.#text.join('') || response.tool_calls.length !== this.#tools.size)
                    throw protocolError();
                const tools = [...this.#tools.entries()].sort((a, b) => a[0] - b[0]);
                for (const [index, [, tool]] of tools.entries()) {
                    const final = response.tool_calls[index];
                    if (tool.id !== final.id || tool.name !== final.name || !same(parseJson(tool.arguments || '{}'), final.arguments))
                        throw protocolError();
                }
                this.#ended = true;
                return { type: 'end', response };
            }
            else
                throw protocolError();
        }
        if (this.#bytes > 8_000_000)
            throw protocolError();
        return structuredClone(value);
    }
}
