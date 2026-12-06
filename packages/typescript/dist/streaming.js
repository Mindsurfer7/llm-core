import { parseJson } from './json.js';
import { protocolError } from './errors.js';
import { parseSSE } from './sse.js';
import { parseResponse, normalizeUsage, unknownUsage } from './protocol.js';
import { isInteger, isObject } from './validation.js';
function object(raw) { if (!isObject(raw))
    throw protocolError(); return raw; }
function identity(previous, value) {
    if (value === undefined)
        return previous;
    if (typeof value !== 'string' || (previous !== undefined && previous !== value))
        throw protocolError();
    return value;
}
function toolDelta(tools, index, id, name, args) {
    if (!isInteger(index) || index >= 64)
        throw protocolError();
    const tool = tools.get(index) ?? { name: '', arguments: '' };
    if (id !== undefined) {
        if (typeof id !== 'string' || (tool.id !== undefined && tool.id !== id))
            throw protocolError();
        tool.id = id;
    }
    if (name !== undefined) {
        if (typeof name !== 'string')
            throw protocolError();
        tool.name += name;
    }
    if (args !== undefined) {
        if (typeof args !== 'string')
            throw protocolError();
        tool.arguments += args;
    }
    if (tool.name.length > 64 || Buffer.byteLength(tool.arguments) > 262144)
        throw protocolError();
    tools.set(index, tool);
    return { type: 'tool_call_delta', index, ...(id === undefined ? {} : { id: id }), ...(name === undefined ? {} : { name: name }), ...(args === undefined ? {} : { arguments_delta: args }) };
}
/** Provider protocols are assembled only after a verified terminal event. */
export async function* parseProviderStream(request, model, chunks, options = {}) {
    let text = '', refusal = '', reason, reported, ended = false;
    let usage = undefined;
    const tools = new Map();
    let rawBody;
    let anthropicStarted = false, anthropicStopped = false;
    const blocks = new Map();
    const googleParts = [];
    let googleRefusal = false, googleToolCount = 0;
    for await (const frame of parseSSE(chunks, options)) {
        if (frame.data === '[DONE]') {
            if (model.provider !== 'openai' && model.provider !== 'openai_compatible')
                throw protocolError();
            if (ended)
                throw protocolError();
            ended = true;
            continue;
        }
        if (ended && (model.provider === 'openai' || model.provider === 'openai_compatible' || model.provider === 'anthropic'))
            throw protocolError();
        let raw;
        try {
            raw = object(parseJson(frame.data));
        }
        catch {
            throw protocolError();
        }
        if (raw.error || raw.type === 'error' || frame.event === 'error')
            throw protocolError();
        if (model.provider === 'openai' || model.provider === 'openai_compatible') {
            reported = identity(reported, raw.model);
            if (raw.usage !== undefined && raw.usage !== null) {
                usage = raw.usage;
                yield { type: 'usage', usage: normalizeUsage(model.provider, usage) };
            }
            if (!Array.isArray(raw.choices) || raw.choices.length > 1)
                throw protocolError();
            for (const entry of raw.choices) {
                const choice = object(entry);
                if (choice.index !== undefined && choice.index !== 0)
                    throw protocolError();
                const delta = object(choice.delta ?? {});
                if (reason !== undefined && (delta.content || delta.refusal || delta.tool_calls))
                    throw protocolError();
                if (delta.content !== undefined && delta.content !== null) {
                    if (typeof delta.content !== 'string')
                        throw protocolError();
                    text += delta.content;
                    if (delta.content)
                        yield { type: 'text_delta', text: delta.content };
                }
                if (delta.refusal !== undefined && delta.refusal !== null) {
                    if (typeof delta.refusal !== 'string')
                        throw protocolError();
                    refusal += delta.refusal;
                    if (delta.refusal)
                        yield { type: 'text_delta', text: delta.refusal };
                }
                if (delta.tool_calls !== undefined) {
                    if (!Array.isArray(delta.tool_calls))
                        throw protocolError();
                    for (const item of delta.tool_calls) {
                        const call = object(item), fn = object(call.function ?? {});
                        yield toolDelta(tools, call.index, call.id, fn.name, fn.arguments);
                    }
                }
                if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
                    if (typeof choice.finish_reason !== 'string' || reason !== undefined)
                        throw protocolError();
                    reason = choice.finish_reason;
                }
            }
        }
        else if (model.provider === 'anthropic') {
            const type = raw.type ?? frame.event;
            if (type === 'ping')
                continue;
            if (type === 'message_start') {
                if (anthropicStarted)
                    throw protocolError();
                anthropicStarted = true;
                const message = object(raw.message);
                reported = identity(reported, message.model);
                usage = message.usage;
                if (message.content !== undefined && (!Array.isArray(message.content) || message.content.length))
                    throw protocolError();
            }
            else if (type === 'content_block_start') {
                if (!anthropicStarted || reason !== undefined || !isInteger(raw.index) || raw.index >= 64 || blocks.has(raw.index))
                    throw protocolError();
                const block = object(raw.content_block);
                if (!['text', 'tool_use', 'thinking', 'redacted_thinking'].includes(String(block.type)))
                    throw protocolError();
                blocks.set(raw.index, { type: String(block.type), stopped: false });
                if (block.type === 'text') {
                    if (typeof block.text !== 'string')
                        throw protocolError();
                    text += block.text;
                    if (block.text)
                        yield { type: 'text_delta', text: block.text };
                }
                if (block.type === 'tool_use') {
                    if (typeof block.id !== 'string' || typeof block.name !== 'string')
                        throw protocolError();
                    yield toolDelta(tools, raw.index, block.id, block.name, undefined);
                    if (block.input !== undefined && (!isObject(block.input) || Object.keys(block.input).length))
                        throw protocolError();
                }
            }
            else if (type === 'content_block_delta') {
                if (!isInteger(raw.index) || !blocks.has(raw.index) || blocks.get(raw.index).stopped)
                    throw protocolError();
                const delta = object(raw.delta), block = blocks.get(raw.index);
                if (delta.type === 'text_delta') {
                    if (block.type !== 'text' || typeof delta.text !== 'string')
                        throw protocolError();
                    text += delta.text;
                    if (delta.text)
                        yield { type: 'text_delta', text: delta.text };
                }
                else if (delta.type === 'input_json_delta') {
                    if (block.type !== 'tool_use')
                        throw protocolError();
                    yield toolDelta(tools, raw.index, undefined, undefined, delta.partial_json);
                }
                else if (!(['thinking_delta', 'signature_delta'].includes(String(delta.type)) && block.type === 'thinking'))
                    throw protocolError();
            }
            else if (type === 'content_block_stop') {
                if (!isInteger(raw.index) || !blocks.has(raw.index) || blocks.get(raw.index).stopped)
                    throw protocolError();
                blocks.get(raw.index).stopped = true;
            }
            else if (type === 'message_delta') {
                if (!anthropicStarted || [...blocks.values()].some(b => !b.stopped))
                    throw protocolError();
                const delta = object(raw.delta);
                if (typeof delta.stop_reason !== 'string' || reason !== undefined)
                    throw protocolError();
                reason = delta.stop_reason;
                if (raw.usage !== undefined) {
                    usage = { ...object(usage ?? {}), ...object(raw.usage) };
                    yield { type: 'usage', usage: normalizeUsage('anthropic', usage) };
                }
            }
            else if (type === 'message_stop') {
                if (!anthropicStarted || reason === undefined || [...blocks.values()].some(b => !b.stopped))
                    throw protocolError();
                anthropicStopped = true;
                ended = true;
                continue;
            }
            else
                throw protocolError();
        }
        else {
            reported = identity(reported, raw.modelVersion);
            if (raw.usageMetadata !== undefined) {
                usage = raw.usageMetadata;
                yield { type: 'usage', usage: normalizeUsage('google', usage) };
            }
            if (isObject(raw.promptFeedback) && raw.promptFeedback.blockReason && raw.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
                googleRefusal = true;
                reason = 'SAFETY';
                ended = true;
                rawBody = raw;
                continue;
            }
            if (ended && Array.isArray(raw.candidates) && raw.candidates.length === 0 && raw.usageMetadata !== undefined)
                continue;
            if (!Array.isArray(raw.candidates) || raw.candidates.length !== 1)
                throw protocolError();
            const candidate = object(raw.candidates[0]);
            if (candidate.index !== undefined && candidate.index !== 0)
                throw protocolError();
            if (candidate.content !== undefined) {
                if (reason !== undefined)
                    throw protocolError();
                const content = object(candidate.content);
                if (!Array.isArray(content.parts))
                    throw protocolError();
                for (const partValue of content.parts) {
                    const part = object(partValue);
                    if (part.text !== undefined) {
                        if (typeof part.text !== 'string')
                            throw protocolError();
                        if (part.thought !== true) {
                            text += part.text;
                            googleParts.push({ text: part.text });
                            if (part.text)
                                yield { type: 'text_delta', text: part.text };
                        }
                    }
                    else if (isObject(part.functionCall)) {
                        const call = part.functionCall;
                        if (typeof call.name !== 'string' || !isObject(call.args ?? {}))
                            throw protocolError();
                        const index = googleToolCount++, id = call.id ?? `call_${googleParts.length}`;
                        if (typeof id !== 'string' || index >= 64)
                            throw protocolError();
                        googleParts.push(part);
                        yield { type: 'tool_call_delta', index, id, name: call.name, arguments_delta: JSON.stringify(call.args ?? {}) };
                    }
                    else
                        throw protocolError();
                }
            }
            if (candidate.finishReason !== undefined) {
                if (typeof candidate.finishReason !== 'string' || reason !== undefined)
                    throw protocolError();
                reason = candidate.finishReason;
                ended = true;
            }
        }
        if (Buffer.byteLength(text) + Buffer.byteLength(refusal) > 4_000_000)
            throw protocolError();
    }
    if (!ended || reason === undefined)
        throw protocolError();
    if (model.provider === 'openai' || model.provider === 'openai_compatible') {
        rawBody = { ...(reported === undefined ? {} : { model: reported }), ...(usage === undefined ? {} : { usage }), choices: [{ index: 0, finish_reason: reason, message: { role: 'assistant', content: text, ...(refusal ? { refusal } : {}), ...(tools.size ? { tool_calls: [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } })) } : {}) } }] };
    }
    else if (model.provider === 'anthropic') {
        if (!anthropicStopped)
            throw protocolError();
        rawBody = { role: 'assistant', ...(reported === undefined ? {} : { model: reported }), ...(usage === undefined ? {} : { usage }), stop_reason: reason, content: [...(text ? [{ type: 'text', text }] : []), ...[...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => { let input; try {
                    input = parseJson(t.arguments || '{}', 'schema');
                }
                catch {
                    throw protocolError('schema');
                } return { type: 'tool_use', id: t.id, name: t.name, input }; })] };
    }
    else if (!googleRefusal) {
        rawBody = { ...(reported === undefined ? {} : { modelVersion: reported }), ...(usage === undefined ? {} : { usageMetadata: usage }), candidates: [{ index: 0, finishReason: reason, content: { role: 'model', parts: googleParts } }] };
    }
    const response = parseResponse(request, model, rawBody);
    yield { type: 'end', response };
}
