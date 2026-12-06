import { LLMError, protocolError } from './errors.js';
import { checkAbort, withSignal, boundedCleanup } from './async.js';
import { isInteger } from './validation.js';
/** Incremental SSE framing with linear scanning, bounded bytes and a separate protocol terminal check. */
export async function* parseSSE(chunks, options = {}) {
    const cap = options.max_frame_bytes ?? 262144, totalCap = options.max_total_bytes ?? 8_000_000;
    const eventCap = options.max_events ?? 100000, idle = options.idle_timeout_ms ?? 30000;
    if (![cap, totalCap, eventCap, idle].every(x => isInteger(x, 1)) || idle > 2_147_483_647)
        throw new LLMError('configuration');
    const iterator = Symbol.asyncIterator in chunks ? chunks[Symbol.asyncIterator]() : chunks[Symbol.iterator]();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let fragments = [], lineBytes = 0, data = [], event = 'message';
    let bytes = 0, frameBytes = 0, events = 0, skipLF = false;
    const append = (value) => {
        if (!value)
            return;
        fragments.push(value);
        lineBytes += Buffer.byteLength(value);
        if (lineBytes + frameBytes > cap)
            throw protocolError();
    };
    const line = () => {
        const value = fragments.join('');
        fragments = [];
        frameBytes += lineBytes + 1;
        lineBytes = 0;
        if (frameBytes > cap)
            throw protocolError();
        if (value === '') {
            const frame = data.length ? { event, data: data.join('\n') } : null;
            data = [];
            event = 'message';
            frameBytes = 0;
            if (frame && ++events > eventCap)
                throw protocolError();
            return frame;
        }
        if (value.startsWith(':'))
            return null;
        const colon = value.indexOf(':'), name = colon < 0 ? value : value.slice(0, colon);
        let val = colon < 0 ? '' : value.slice(colon + 1);
        if (val.startsWith(' '))
            val = val.slice(1);
        if (name === 'data')
            data.push(val);
        else if (name === 'event')
            event = val;
        return null;
    };
    try {
        for (;;) {
            checkAbort(options.signal);
            let timer;
            const item = await withSignal(Promise.race([
                Promise.resolve(iterator.next()),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new LLMError('timeout', { request_may_have_executed: true })), idle); }),
            ]), options.signal).finally(() => clearTimeout(timer));
            let decoded;
            if (item.done)
                decoded = decoder.decode();
            else {
                if (!(item.value instanceof Uint8Array))
                    throw protocolError();
                bytes += item.value.byteLength;
                if (bytes > totalCap)
                    throw protocolError();
                decoded = decoder.decode(item.value, { stream: true });
            }
            let offset = 0;
            if (skipLF && decoded.length) {
                if (decoded[0] === '\n')
                    offset = 1;
                skipLF = false;
            }
            const breaks = /[\r\n]/gu;
            breaks.lastIndex = offset;
            let match;
            while ((match = breaks.exec(decoded))) {
                append(decoded.slice(offset, match.index));
                const c = decoded[match.index];
                offset = match.index + 1;
                if (c === '\r') {
                    if (decoded[offset] === '\n') {
                        offset++;
                        breaks.lastIndex = offset;
                    }
                    else if (offset === decoded.length)
                        skipLF = true;
                }
                const frame = line();
                if (frame)
                    yield frame;
            }
            append(decoded.slice(offset));
            if (item.done) {
                if (lineBytes || data.length)
                    throw protocolError();
                return;
            }
        }
    }
    catch (error) {
        if (error instanceof LLMError)
            throw error;
        throw protocolError();
    }
    finally {
        if (iterator.return)
            await boundedCleanup(() => iterator.return(), options.signal);
    }
}
