import { type ErrorCode } from './errors.js';
/** Reject duplicate decoded object keys and invalid Unicode; never expose source text in errors. */
export declare function parseJson(text: string, code?: ErrorCode, maxBytes?: number): unknown;
export declare function validUnicode(value: string): boolean;
