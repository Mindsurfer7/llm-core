import { LLMError, protocolError } from './errors.js';
/** Reject duplicate decoded object keys and invalid Unicode; never expose source text in errors. */
export function parseJson(text, code = 'protocol', maxBytes = 8_000_000) {
    const fail = () => { throw protocolError(code); };
    if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes)
        fail();
    let pos = 0, nodes = 0;
    const whitespace = () => { while (pos < text.length && /[\x20\x09\x0a\x0d]/u.test(text[pos]))
        pos++; };
    const string = () => {
        if (text[pos] !== '"')
            fail();
        const start = pos++;
        let escaped = false;
        while (pos < text.length) {
            const c = text[pos++];
            if (!escaped && c === '"') {
                let value;
                try {
                    value = JSON.parse(text.slice(start, pos));
                }
                catch {
                    fail();
                }
                if (typeof value !== 'string' || !validUnicode(value))
                    fail();
                return value;
            }
            if (!escaped && c === '\\')
                escaped = true;
            else
                escaped = false;
        }
        return fail();
    };
    const value = (depth) => {
        if (depth > 40 || ++nodes > 50000)
            fail();
        whitespace();
        const c = text[pos];
        if (c === '"')
            return string();
        if (c === '{') {
            pos++;
            whitespace();
            const result = {}, seen = new Set();
            if (text[pos] === '}') {
                pos++;
                return result;
            }
            for (;;) {
                whitespace();
                const key = string();
                if (seen.has(key))
                    fail();
                seen.add(key);
                whitespace();
                if (text[pos++] !== ':')
                    fail();
                Object.defineProperty(result, key, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });
                whitespace();
                const end = text[pos++];
                if (end === '}')
                    return result;
                if (end !== ',')
                    fail();
            }
        }
        if (c === '[') {
            pos++;
            whitespace();
            const result = [];
            if (text[pos] === ']') {
                pos++;
                return result;
            }
            for (;;) {
                result.push(value(depth + 1));
                whitespace();
                const end = text[pos++];
                if (end === ']')
                    return result;
                if (end !== ',')
                    fail();
            }
        }
        for (const [word, result] of [['true', true], ['false', false], ['null', null]])
            if (text.startsWith(word, pos)) {
                pos += word.length;
                return result;
            }
        const match = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
        match.lastIndex = pos;
        const number = match.exec(text);
        if (!number)
            fail();
        pos = match.lastIndex;
        const result = Number(number[0]);
        if (!Number.isFinite(result) || Math.abs(result) > Number.MAX_SAFE_INTEGER)
            fail();
        return result;
    };
    try {
        const result = value(0);
        whitespace();
        if (pos !== text.length)
            fail();
        return result;
    }
    catch (error) {
        if (error instanceof LLMError)
            throw error;
        return fail();
    }
}
export function validUnicode(value) {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(++i);
            if (!(next >= 0xdc00 && next <= 0xdfff))
                return false;
        }
        else if (code >= 0xdc00 && code <= 0xdfff)
            return false;
    }
    return true;
}
