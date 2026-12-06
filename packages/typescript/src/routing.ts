import { LLMError } from './errors.js';
import { validateRequest, validateModel, validatePolicy, assert, isInteger, canonicalJson } from './validation.js';
import type { Capability, LLMRequest, Model, RoutingPolicy } from './types.js';
export function inputTokenUpperBound(request: LLMRequest): number {
  return Buffer.byteLength(canonicalJson({ messages: request.messages, tools: request.tools ?? [], response_schema: request.response_schema ?? null }));
}
export function requiredCapabilities(request: LLMRequest, stream = false): Capability[] {
  return [...new Set<Capability>([...(request.required_capabilities ?? []), ...(request.tools?.length ? ['tools' as const] : []),
    ...(request.response_schema ? ['json_schema' as const] : []), ...(request.reasoning ? ['reasoning' as const] : []), ...(stream ? ['streaming' as const] : [])])];
}
export function assertModelSupports(request: LLMRequest, model: Model, stream = false): void {
  validateRequest(request); validateModel(model);
  if (model.enabled === false || request.data_classification === 'secret' || !model.allowed_classifications.includes(request.data_classification)) throw new LLMError('policy_denied');
  if (requiredCapabilities(request,stream).some(c=>!model.capabilities.includes(c)) ||
    (request.reasoning && !model.reasoning_levels?.includes(request.reasoning))) throw new LLMError('unsupported');
  if (request.max_output_tokens > model.max_output_tokens || inputTokenUpperBound(request) + request.max_output_tokens > model.context_window) throw new LLMError('context_length');
  if (request.model && request.model !== model.id) throw new LLMError('policy_denied');
}
export function selectCandidates(request: LLMRequest, models: readonly Model[], policy: RoutingPolicy): Model[] {
  validateRequest(request); assert(Array.isArray(models), 'configuration'); models.forEach(validateModel); validatePolicy(policy,models);
  if (request.data_classification === 'secret') throw new LLMError('policy_denied');
  const route = Object.hasOwn(policy.routes,request.task) ? policy.routes[request.task]! : policy.routes['*'] ?? [];
  const byId = new Map(models.map(m=>[m.id,m])); const result: Model[] = [];
  for (const id of route) {
    const model=byId.get(id)!;
    if (!policy.allowed_providers.includes(model.provider) || (policy.allowed_models && !policy.allowed_models.includes(id))) continue;
    try { assertModelSupports(request,model); result.push(model); }
    catch (error) { if (!(error instanceof LLMError) || !['policy_denied','unsupported','context_length'].includes(error.code)) throw error; }
  }
  if (!result.length) throw new LLMError('policy_denied');
  return result;
}
export function estimateCost(model: Model, inputTokens: number | null, outputTokens: number | null): number | null {
  validateModel(model);
  assert(inputTokens === null || isInteger(inputTokens), 'invalid_request'); assert(outputTokens === null || isInteger(outputTokens), 'invalid_request');
  if (inputTokens === null || outputTokens === null) return null;
  const result=BigInt(inputTokens)*BigInt(model.input_nanos_per_token)+BigInt(outputTokens)*BigInt(model.output_nanos_per_token);
  assert(result <= BigInt(Number.MAX_SAFE_INTEGER), 'invalid_request'); return Number(result);
}

export const estimateInputTokens = inputTokenUpperBound;
