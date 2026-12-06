import AjvModule from 'ajv';
import Ajv2020Module from 'ajv/dist/2020.js';
import formatsModule from 'ajv-formats';
import { validUnicode } from './json.js';
import { LLMError, protocolError } from './errors.js';
import { PROVIDERS, CLASSIFICATIONS, CAPABILITIES } from './types.js';
const Ajv = AjvModule.default ?? AjvModule;
const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
const addFormats = formatsModule.default ?? formatsModule;
const options = { allErrors: false, strict: false, strictTypes: false, allowUnionTypes: true, ownProperties: true, verbose: false };
const schemaFormats = new Set(['date', 'time', 'date-time', 'email', 'hostname', 'ipv4', 'ipv6', 'uri', 'uri-reference', 'uuid', 'regex']);
const schemaCache = new Map();
export const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export const isInteger = (x, min = 0) => typeof x === 'number' && Number.isSafeInteger(x) && x >= min;
export const isString = (x, max = 200) => typeof x === 'string' && x.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(x);
export const isToolName = (x) => typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(x);
export function assert(condition, code = 'invalid_request') { if (!condition)
    throw new LLMError(code); }
function keys(value, allowed, code) { assert(Object.keys(value).every(x => allowed.includes(x)), code); }
export function jsonStringify(value, code = 'invalid_request', maxBytes = 1048576) {
    let nodes = 0;
    const walk = (v, depth, seen) => {
        assert(++nodes <= 50000 && depth <= 40, code);
        if (typeof v === 'string') {
            assert(validUnicode(v), code);
            return;
        }
        if (v === null || typeof v === 'boolean')
            return;
        if (typeof v === 'number') {
            assert(Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER, code);
            return;
        }
        assert(typeof v === 'object' && v !== null && !seen.has(v), code);
        seen.add(v);
        assert(Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null, code);
        if (!Array.isArray(v))
            assert(Object.keys(v).every(validUnicode), code);
        for (const item of Array.isArray(v) ? v : Object.values(v))
            walk(item, depth + 1, seen);
        seen.delete(v);
    };
    walk(value, 0, new Set());
    try {
        const encoded = JSON.stringify(value);
        assert(Buffer.byteLength(encoded) <= maxBytes, code);
        return encoded;
    }
    catch (error) {
        if (error instanceof LLMError)
            throw error;
        throw new LLMError(code);
    }
}
export function schemaValidator(schema) {
    assert(isObject(schema));
    const key = jsonStringify(schema);
    assert(Buffer.byteLength(key) <= 65536);
    const checkRefs = (value, depth = 0) => {
        assert(depth <= 32);
        if (Array.isArray(value)) {
            for (const v of value)
                checkRefs(v, depth + 1);
            return;
        }
        if (!isObject(value))
            return;
        for (const [k, v] of Object.entries(value)) {
            if (k === '$ref' || k === '$dynamicRef' || k === '$recursiveRef')
                assert(typeof v === 'string' && v.startsWith('#'));
            if (k === 'format')
                assert(typeof v === 'string' && schemaFormats.has(v));
            // Limit regular expression length; schemas are trusted application configuration.
            if (k === 'pattern')
                assert(typeof v === 'string' && v.length <= 512);
            checkRefs(v, depth + 1);
        }
    };
    checkRefs(schema);
    const cached = schemaCache.get(key);
    if (cached)
        return cached;
    try {
        const dialect = schema.$schema;
        assert(dialect === undefined || dialect === 'http://json-schema.org/draft-07/schema#' || dialect === 'https://json-schema.org/draft/2020-12/schema');
        const compiler = dialect === 'https://json-schema.org/draft/2020-12/schema' ? new Ajv2020(options) : new Ajv(options);
        addFormats(compiler);
        const validator = compiler.compile(schema);
        if (schemaCache.size >= 128)
            schemaCache.delete(schemaCache.keys().next().value);
        schemaCache.set(key, validator);
        return validator;
    }
    catch {
        throw new LLMError('invalid_request');
    }
}
export function validateOutput(schema, value) {
    try {
        jsonStringify(value, 'schema');
        if (!schemaValidator(schema)(value))
            throw protocolError('schema');
    }
    catch {
        throw protocolError('schema');
    }
}
export function validateRequest(value) {
    assert(isObject(value));
    keys(value, ['version', 'id', 'project_id', 'task', 'messages', 'max_output_tokens', 'data_classification', 'model', 'temperature', 'response_schema', 'tools', 'tool_choice', 'reasoning', 'required_capabilities'], 'invalid_request');
    assert(value.version === 1 && isString(value.id) && isString(value.project_id) && isString(value.task));
    assert(isInteger(value.max_output_tokens, 1) && value.max_output_tokens <= 1_000_000);
    assert(CLASSIFICATIONS.includes(value.data_classification));
    assert(Array.isArray(value.messages) && value.messages.length > 0 && value.messages.length <= 1024);
    const seenCalls = new Map(), pending = new Set();
    let nonSystemSeen = false;
    for (const message of value.messages) {
        assert(isObject(message));
        keys(message, ['role', 'content', 'tool_call_id', 'tool_calls'], 'invalid_request');
        assert(['system', 'user', 'assistant', 'tool'].includes(String(message.role)) && typeof message.content === 'string');
        if (message.role === 'system')
            assert(!nonSystemSeen);
        else
            nonSystemSeen = true;
        if (message.role !== 'tool')
            assert(pending.size === 0);
        if (message.tool_call_id !== undefined)
            assert(message.role === 'tool' && isString(message.tool_call_id));
        if (message.role === 'tool') {
            assert(typeof message.tool_call_id === 'string' && pending.has(message.tool_call_id));
            pending.delete(message.tool_call_id);
        }
        if (message.tool_calls !== undefined) {
            assert(message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0 && message.tool_calls.length <= 64);
            for (const call of message.tool_calls) {
                assert(isObject(call));
                keys(call, ['id', 'name', 'arguments', 'provider_data'], 'invalid_request');
                validateProviderData(call.provider_data);
                assert(isString(call.id) && isToolName(call.name) && isObject(call.arguments));
                assert(!seenCalls.has(call.id));
                seenCalls.set(call.id, call.name);
                pending.add(call.id);
            }
        }
    }
    assert(nonSystemSeen && pending.size === 0);
    if (value.model !== undefined)
        assert(isString(value.model));
    if (value.temperature !== undefined)
        assert(typeof value.temperature === 'number' && Number.isFinite(value.temperature) && value.temperature >= 0 && value.temperature <= 2);
    if (value.reasoning !== undefined)
        assert(['low', 'medium', 'high'].includes(String(value.reasoning)));
    if (value.tools !== undefined) {
        assert(Array.isArray(value.tools) && value.tools.length <= 64);
        const names = new Set();
        for (const tool of value.tools) {
            assert(isObject(tool));
            keys(tool, ['name', 'description', 'parameters'], 'invalid_request');
            assert(isToolName(tool.name) && !names.has(tool.name));
            names.add(tool.name);
            if (tool.description !== undefined)
                assert(typeof tool.description === 'string' && tool.description.length <= 4096);
            assert(isObject(tool.parameters));
            schemaValidator(tool.parameters);
        }
    }
    if (value.tool_choice !== undefined)
        assert(['auto', 'none', 'required'].includes(String(value.tool_choice)) && Array.isArray(value.tools) && value.tools.length > 0);
    if (value.response_schema !== undefined) {
        assert(isObject(value.response_schema));
        schemaValidator(value.response_schema);
    }
    if (value.required_capabilities !== undefined)
        assert(Array.isArray(value.required_capabilities) && new Set(value.required_capabilities).size === value.required_capabilities.length && value.required_capabilities.every(c => CAPABILITIES.includes(c)));
    jsonStringify(value);
}
export function validateModel(value) {
    assert(isObject(value), 'configuration');
    keys(value, ['id', 'provider', 'model', 'capabilities', 'context_window', 'max_output_tokens', 'allowed_classifications', 'input_nanos_per_token', 'output_nanos_per_token', 'reasoning_levels', 'enabled'], 'configuration');
    assert(isString(value.id) && isString(value.model) && PROVIDERS.includes(value.provider), 'configuration');
    assert(isInteger(value.context_window, 1) && isInteger(value.max_output_tokens, 1) && value.max_output_tokens <= value.context_window, 'configuration');
    assert(isInteger(value.input_nanos_per_token) && isInteger(value.output_nanos_per_token), 'configuration');
    assert(Array.isArray(value.capabilities) && new Set(value.capabilities).size === value.capabilities.length && value.capabilities.every(c => CAPABILITIES.includes(c)), 'configuration');
    assert(Array.isArray(value.allowed_classifications) && new Set(value.allowed_classifications).size === value.allowed_classifications.length && value.allowed_classifications.every(c => CLASSIFICATIONS.includes(c)), 'configuration');
    if (value.enabled !== undefined)
        assert(typeof value.enabled === 'boolean', 'configuration');
    if (value.reasoning_levels !== undefined)
        assert(Array.isArray(value.reasoning_levels) && new Set(value.reasoning_levels).size === value.reasoning_levels.length && value.reasoning_levels.every(c => ['low', 'medium', 'high'].includes(String(c))), 'configuration');
}
export function validatePolicy(value, models) {
    assert(isObject(value), 'configuration');
    keys(value, ['allowed_providers', 'allowed_models', 'routes', 'max_attempts', 'timeout_ms', 'retry_ambiguous', 'max_retry_delay_ms'], 'configuration');
    assert(Array.isArray(value.allowed_providers) && new Set(value.allowed_providers).size === value.allowed_providers.length && value.allowed_providers.every(p => PROVIDERS.includes(p)), 'configuration');
    const ids = new Set(models.map(m => m.id));
    assert(ids.size === models.length, 'configuration');
    if (value.allowed_models !== undefined)
        assert(Array.isArray(value.allowed_models) && new Set(value.allowed_models).size === value.allowed_models.length && value.allowed_models.every(m => typeof m === 'string' && ids.has(m)), 'configuration');
    assert(isObject(value.routes), 'configuration');
    for (const [task, route] of Object.entries(value.routes))
        assert((task === '*' || isString(task)) && Array.isArray(route) && new Set(route).size === route.length && route.every(m => typeof m === 'string' && ids.has(m)), 'configuration');
    if (value.max_attempts !== undefined)
        assert(isInteger(value.max_attempts, 1) && value.max_attempts <= 5, 'configuration');
    if (value.timeout_ms !== undefined)
        assert(isInteger(value.timeout_ms, 1) && value.timeout_ms <= 2_147_483_647, 'configuration');
    if (value.max_retry_delay_ms !== undefined)
        assert(isInteger(value.max_retry_delay_ms) && value.max_retry_delay_ms <= 2_147_483_647, 'configuration');
    if (value.retry_ambiguous !== undefined)
        assert(typeof value.retry_ambiguous === 'boolean', 'configuration');
}
export function validateProviderData(value) {
    if (value === undefined)
        return;
    assert(isObject(value) && Object.keys(value).length === 1 && isObject(value.google));
    assert(Object.keys(value.google).length === 1 && typeof value.google.thought_signature === 'string' && value.google.thought_signature.length > 0 && Buffer.byteLength(value.google.thought_signature) <= 65536);
}
export function canonicalJson(value) {
    jsonStringify(value);
    const sorted = (v) => Array.isArray(v) ? '[' + v.map(sorted).join(',') + ']' : isObject(v)
        ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + sorted(v[k])).join(',') + '}' : JSON.stringify(v);
    return sorted(value);
}
