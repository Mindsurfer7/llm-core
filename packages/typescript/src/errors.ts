export type ErrorCode = 'configuration' | 'invalid_request' | 'unsupported' | 'policy_denied' | 'context_length'
  | 'budget_exceeded' | 'circuit_open' | 'auth' | 'rate_limit' | 'unavailable' | 'timeout' | 'cancelled'
  | 'transport' | 'protocol' | 'schema' | 'refusal';
const messages: Record<ErrorCode, string> = {
  configuration: 'Invalid LLM configuration', invalid_request: 'Invalid LLM request', unsupported: 'Unsupported LLM capability',
  policy_denied: 'LLM routing policy denied the request', context_length: 'LLM context limit exceeded',
  budget_exceeded: 'LLM budget exceeded', circuit_open: 'LLM circuit is open', auth: 'Provider authentication failed',
  rate_limit: 'Provider rate limit reached', unavailable: 'Provider unavailable', timeout: 'LLM deadline exceeded',
  cancelled: 'LLM request cancelled', transport: 'Provider transport failed', protocol: 'Invalid provider response',
  schema: 'LLM output failed schema validation', refusal: 'Provider refused the request',
};
export class LLMError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly request_may_have_executed: boolean;
  readonly retry_after_ms?: number;
  constructor(code: ErrorCode, options: { retryable?: boolean; request_may_have_executed?: boolean; retry_after_ms?: number } = {}) {
    super(messages[code]); this.name = 'LLMError'; this.code = code;
    this.retryable = options.retryable ?? false;
    this.request_may_have_executed = options.request_may_have_executed ?? false;
    if (options.retry_after_ms !== undefined) {
      if (!Number.isSafeInteger(options.retry_after_ms) || options.retry_after_ms < 0) throw new TypeError('Invalid retry delay');
      this.retry_after_ms = options.retry_after_ms;
    }
  }
  toJSON() { return { code: this.code, message: this.message, retryable: this.retryable,
    request_may_have_executed: this.request_may_have_executed,
    ...(this.retry_after_ms === undefined ? {} : { retry_after_ms: this.retry_after_ms }) }; }
}
export { LLMError as ProviderError };
export function normalizeHttpError(status: number, retryAfterMs?: number | null): LLMError {
  if (!Number.isInteger(status) || status < 100 || status > 599 ||
      (retryAfterMs != null && (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0))) throw new LLMError('configuration');
  const code = status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate_limit' : status >= 500 ? 'unavailable'
    : status === 400 ? 'invalid_request' : 'protocol';
  return new LLMError(code, { retryable: status === 429 || status >= 500, request_may_have_executed: status >= 500,
    ...(retryAfterMs == null ? {} : { retry_after_ms: retryAfterMs }) });
}
export function protocolError(code: ErrorCode = 'protocol'): LLMError { return new LLMError(code, { request_may_have_executed: true }); }
export function safeError(value: unknown, dispatched = true): LLMError {
  return value instanceof LLMError ? value : new LLMError('transport', { retryable: true, request_may_have_executed: dispatched });
}
