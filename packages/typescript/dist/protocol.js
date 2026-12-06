import { parseJson } from './json.js';
import { LLMError, protocolError } from './errors.js';
import { assertModelSupports, estimateCost } from './routing.js';
import { assert, isObject, isInteger, isString, isToolName, validateRequest, validateModel, validateOutput, jsonStringify } from './validation.js';
const own = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined;
export function prepareRequest(request, model, options = {}) {
    assertModelSupports(request, model, options.stream ?? false);
    const stream = options.stream ?? false;
    if (typeof stream !== 'boolean')
        throw new LLMError('invalid_request');
    const system = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
    const tools = request.tools ?? [];
    if (model.provider !== 'google' && request.messages.some(m => m.tool_calls?.some(c => c.provider_data)))
        throw new LLMError('unsupported');
    if (model.provider === 'openai' || model.provider === 'openai_compatible') {
        const body = { model: model.model, messages: request.messages.map(m => ({ role: m.role, content: m.content,
                ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}), ...(m.tool_calls ? { tool_calls: m.tool_calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } : {}) })),
            max_completion_tokens: request.max_output_tokens, store: false, n: 1, stream,
            ...(stream ? { stream_options: { include_usage: true } } : {}), ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(request.reasoning ? { reasoning_effort: request.reasoning } : {}),
            ...(tools.length ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, parameters: t.parameters, ...(t.description !== undefined ? { description: t.description } : {}) } })) } : {}),
            ...(request.tool_choice ? { tool_choice: request.tool_choice } : {}),
            ...(request.response_schema ? { response_format: { type: 'json_schema', json_schema: { name: 'llm_core_response', strict: true, schema: request.response_schema } } } : {}) };
        return { provider: model.provider, path: '/v1/chat/completions', body };
    }
    if (model.provider === 'anthropic') {
        if (request.temperature !== undefined && request.temperature > 1)
            throw new LLMError('unsupported');
        // Thinking/tool histories require opaque signed thinking blocks absent from v1.
        if (request.reasoning && (request.temperature !== undefined || request.messages.some(m => m.tool_calls?.length)))
            throw new LLMError('unsupported');
        const messages = [];
        for (const m of request.messages.filter(m => m.role !== 'system')) {
            const role = m.role === 'assistant' ? 'assistant' : 'user';
            const content = m.role === 'tool' ? [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }]
                : [...(m.content ? [{ type: 'text', text: m.content }] : []), ...(m.tool_calls?.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments })) ?? [])];
            const previous = messages.at(-1);
            if (previous?.role === role)
                previous.content.push(...content);
            else
                messages.push({ role, content });
        }
        const outputConfig = { ...(request.response_schema ? { format: { type: 'json_schema', schema: request.response_schema } } : {}), ...(request.reasoning ? { effort: request.reasoning } : {}) };
        return { provider: model.provider, path: '/v1/messages', body: { model: model.model, max_tokens: request.max_output_tokens, messages, stream,
                ...(system ? { system } : {}), ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
                ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
                ...(tools.length ? { tools: tools.map(t => ({ name: t.name, input_schema: t.parameters, ...(t.description !== undefined ? { description: t.description } : {}) })) } : {}),
                ...(request.tool_choice ? { tool_choice: { type: request.tool_choice === 'required' ? 'any' : request.tool_choice } } : {}) } };
    }
    const names = new Map();
    const contents = [];
    for (const m of request.messages.filter(m => m.role !== 'system')) {
        const role = m.role === 'assistant' ? 'model' : 'user';
        const parts = [];
        if (m.role === 'tool') {
            const name = names.get(m.tool_call_id);
            if (!name)
                throw new LLMError('invalid_request');
            parts.push({ functionResponse: { id: m.tool_call_id, name, response: { result: m.content } } });
        }
        else {
            if (m.content)
                parts.push({ text: m.content });
            for (const call of m.tool_calls ?? []) {
                names.set(call.id, call.name);
                parts.push({ functionCall: { id: call.id, name: call.name, args: call.arguments }, ...(call.provider_data ? { thoughtSignature: call.provider_data.google.thought_signature } : {}) });
            }
        }
        const previous = contents.at(-1);
        if (previous?.role === role)
            previous.parts.push(...parts);
        else
            contents.push({ role, parts });
    }
    return { provider: model.provider, path: `/v1beta/models/${encodeURIComponent(model.model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
        body: { contents, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
            generationConfig: { candidateCount: 1, maxOutputTokens: request.max_output_tokens,
                ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
                ...(request.reasoning ? { thinkingConfig: { thinkingLevel: request.reasoning.toUpperCase() } } : {}),
                ...(request.response_schema ? { responseMimeType: 'application/json', responseJsonSchema: request.response_schema } : {}) },
            ...(tools.length ? { tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, parametersJsonSchema: t.parameters, ...(t.description !== undefined ? { description: t.description } : {}) })) }] } : {}),
            ...(request.tool_choice ? { toolConfig: { functionCallingConfig: { mode: { auto: 'AUTO', none: 'NONE', required: 'ANY' }[request.tool_choice] } } } : {}) } };
}
export const unknownUsage = () => ({ input_tokens: null, output_tokens: null, total_tokens: null });
function token(value) { if (value === null || value === undefined)
    return null; if (!isInteger(value))
    throw protocolError(); return value; }
function plus(a, b) { if (a === null || b === null)
    return null; const sum = a + b; if (!Number.isSafeInteger(sum))
    throw protocolError(); return sum; }
export function normalizeUsage(provider, raw) {
    if (raw === undefined || raw === null)
        return unknownUsage();
    if (!isObject(raw))
        throw protocolError();
    let input, output, total;
    if (provider === 'google') {
        input = token(raw.promptTokenCount);
        output = token(raw.candidatesTokenCount);
        if (raw.toolUsePromptTokenCount !== undefined)
            input = plus(input, token(raw.toolUsePromptTokenCount));
        if (raw.thoughtsTokenCount !== undefined)
            output = plus(output, token(raw.thoughtsTokenCount));
        total = token(raw.totalTokenCount);
    }
    else if (provider === 'anthropic') {
        input = token(raw.input_tokens);
        output = token(raw.output_tokens);
        // Cache tokens have separate prices. Never silently price them as standard input.
        for (const k of ['cache_creation_input_tokens', 'cache_read_input_tokens'])
            if (raw[k] !== undefined)
                input = plus(input, token(raw[k]));
        total = token(raw.total_tokens);
    }
    else {
        input = token(raw.prompt_tokens);
        output = token(raw.completion_tokens);
        total = token(raw.total_tokens);
    }
    const summed = plus(input, output);
    if (total === null)
        total = summed;
    if (total !== null && summed !== null && total !== summed)
        throw protocolError();
    return { input_tokens: input, output_tokens: output, total_tokens: total };
}
function reportedModel(raw, key) {
    const value = own(raw, key);
    if (value === undefined || value === null)
        return null;
    if (!isString(value))
        throw protocolError();
    return value;
}
function parseArguments(raw) {
    if (typeof raw === 'string') {
        try {
            raw = parseJson(raw, 'schema');
        }
        catch {
            throw protocolError('schema');
        }
    }
    if (!isObject(raw))
        throw protocolError('schema');
    try {
        jsonStringify(raw, 'schema');
    }
    catch {
        throw protocolError('schema');
    }
    return raw;
}
function normalizeTools(request, calls) {
    const names = new Map((request.tools ?? []).map(t => [t.name, t])), ids = new Set();
    for (const call of calls) {
        if (!isString(call.id) || !isToolName(call.name) || ids.has(call.id) || !names.has(call.name) || request.tool_choice === 'none')
            throw protocolError('schema');
        ids.add(call.id);
        validateOutput(names.get(call.name).parameters, call.arguments);
    }
    return calls;
}
export function finalizeResponse(request, model, values) {
    if (Buffer.byteLength(values.text) > 4_000_000 || values.tool_calls.length > 64)
        throw protocolError();
    normalizeTools(request, values.tool_calls);
    if (values.finish_reason === 'tool_calls' && !values.tool_calls.length)
        throw protocolError();
    if (values.tool_calls.length && values.finish_reason !== 'tool_calls')
        throw protocolError();
    if (request.tool_choice === 'required' && !values.tool_calls.length && values.finish_reason === 'stop')
        throw protocolError('schema');
    let json;
    if (request.response_schema && values.finish_reason !== 'tool_calls') {
        if (values.finish_reason === 'refusal')
            throw protocolError('refusal');
        if (values.finish_reason === 'length')
            throw protocolError();
        try {
            json = parseJson(values.text, 'schema');
        }
        catch {
            throw protocolError('schema');
        }
        validateOutput(request.response_schema, json);
    }
    return { version: 1, request_id: request.id, provider: model.provider, ...values,
        cost_nanos: estimateCost(model, values.usage.input_tokens, values.usage.output_tokens), attempts: 1, ...(json === undefined ? {} : { json }) };
}
export function parseResponse(request, model, body) {
    validateRequest(request);
    validateModel(model);
    if (!isObject(body) || body.error)
        throw protocolError();
    // Bound pure parser inputs as well as HTTP bodies.
    try {
        if (Buffer.byteLength(jsonStringify(body, 'protocol', 8_000_000)) > 4_000_000)
            throw protocolError();
    }
    catch {
        throw protocolError();
    }
    let text = '', calls = [], finish, reported, usage;
    if (model.provider === 'openai' || model.provider === 'openai_compatible') {
        if (!Array.isArray(body.choices) || body.choices.length !== 1 || !isObject(body.choices[0]))
            throw protocolError();
        const choice = body.choices[0];
        if (choice.index !== undefined && choice.index !== 0)
            throw protocolError();
        if (!isObject(choice.message))
            throw protocolError();
        const message = choice.message;
        if (message.role !== undefined && message.role !== 'assistant')
            throw protocolError();
        if (message.content !== undefined && message.content !== null && typeof message.content !== 'string')
            throw protocolError();
        if (message.refusal !== undefined && message.refusal !== null && typeof message.refusal !== 'string')
            throw protocolError();
        text = typeof message.content === 'string' ? message.content : '';
        if (!text && typeof message.refusal === 'string')
            text = message.refusal;
        if (message.tool_calls !== undefined) {
            if (!Array.isArray(message.tool_calls))
                throw protocolError();
            calls = message.tool_calls.map(c => {
                if (!isObject(c) || c.type !== 'function' || !isObject(c.function) || typeof c.id !== 'string' || typeof c.function.name !== 'string')
                    throw protocolError();
                return { id: c.id, name: c.function.name, arguments: parseArguments(c.function.arguments) };
            });
        }
        const mapping = { stop: 'stop', tool_calls: 'tool_calls', length: 'length', content_filter: 'refusal' };
        if (typeof choice.finish_reason !== 'string' || !mapping[choice.finish_reason])
            throw protocolError();
        finish = message.refusal ? 'refusal' : mapping[choice.finish_reason];
        usage = normalizeUsage(model.provider, body.usage);
        reported = reportedModel(body, 'model');
    }
    else if (model.provider === 'anthropic') {
        if (!Array.isArray(body.content) || body.role !== undefined && body.role !== 'assistant')
            throw protocolError();
        for (const part of body.content) {
            if (!isObject(part))
                throw protocolError();
            if (part.type === 'text') {
                if (typeof part.text !== 'string')
                    throw protocolError();
                text += part.text;
            }
            else if (part.type === 'tool_use') {
                if (typeof part.id !== 'string' || typeof part.name !== 'string')
                    throw protocolError();
                calls.push({ id: part.id, name: part.name, arguments: parseArguments(part.input) });
            }
            else if (!['thinking', 'redacted_thinking'].includes(String(part.type)))
                throw protocolError();
        }
        const mapping = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', refusal: 'refusal' };
        if (typeof body.stop_reason !== 'string' || !mapping[body.stop_reason])
            throw protocolError();
        finish = mapping[body.stop_reason];
        usage = normalizeUsage(model.provider, body.usage);
        reported = reportedModel(body, 'model');
    }
    else {
        if (isObject(body.promptFeedback) && body.promptFeedback.blockReason && body.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
            return finalizeResponse(request, model, { model: reportedModel(body, 'modelVersion'), text: '', tool_calls: [], finish_reason: 'refusal', usage: normalizeUsage('google', body.usageMetadata) });
        }
        if (!Array.isArray(body.candidates) || body.candidates.length !== 1 || !isObject(body.candidates[0]))
            throw protocolError();
        const candidate = body.candidates[0];
        if (candidate.index !== undefined && candidate.index !== 0)
            throw protocolError();
        if (!isObject(candidate.content) || !Array.isArray(candidate.content.parts))
            throw protocolError();
        for (const [index, part] of candidate.content.parts.entries()) {
            if (!isObject(part))
                throw protocolError();
            if (part.text !== undefined) {
                if (typeof part.text !== 'string')
                    throw protocolError();
                if (part.thought !== true)
                    text += part.text;
            }
            else if (isObject(part.functionCall)) {
                const fn = part.functionCall;
                if (typeof fn.name !== 'string')
                    throw protocolError();
                // Older generateContent models omit IDs; deterministic per-response IDs preserve local correlation.
                const id = fn.id === undefined ? `call_${index}` : fn.id;
                if (typeof id !== 'string')
                    throw protocolError();
                const call = { id, name: fn.name, arguments: parseArguments(fn.args ?? {}) };
                if (part.thoughtSignature !== undefined) {
                    if (typeof part.thoughtSignature !== 'string' || !part.thoughtSignature || Buffer.byteLength(part.thoughtSignature) > 65536)
                        throw protocolError();
                    call.provider_data = { google: { thought_signature: part.thoughtSignature } };
                }
                calls.push(call);
            }
            else
                throw protocolError();
        }
        const mapping = { STOP: calls.length ? 'tool_calls' : 'stop', MAX_TOKENS: 'length', SAFETY: 'refusal', RECITATION: 'refusal', BLOCKLIST: 'refusal', PROHIBITED_CONTENT: 'refusal', SPII: 'refusal' };
        if (typeof candidate.finishReason !== 'string' || !mapping[candidate.finishReason])
            throw protocolError();
        finish = mapping[candidate.finishReason];
        usage = normalizeUsage(model.provider, body.usageMetadata);
        reported = reportedModel(body, 'modelVersion');
    }
    const result = finalizeResponse(request, model, { model: reported, text, tool_calls: calls, finish_reason: finish, usage });
    if (model.provider === 'anthropic' && isObject(body.usage) && ['cache_creation_input_tokens', 'cache_read_input_tokens'].some(k => typeof body.usage === 'object' && body.usage !== null && Number(body.usage[k] ?? 0) > 0))
        result.cost_nanos = null;
    return result;
}
