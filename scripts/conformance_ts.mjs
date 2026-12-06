import {readFile} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = process.env.LLM_CORE_TS_ENTRY || resolve(root, 'packages/typescript/dist/index.js');
const core = await import(pathToFileURL(entry).href);
const fixtures = JSON.parse(await readFile(resolve(root, 'tests/fixtures/conformance.v1.json'), 'utf8'));
const models = new Map(fixtures.models.map(model => [model.id, model]));
const result = {routing: {}, costs: {}, http_errors: {}, responses: {}, invalid_requests: {}, input_estimates: {}};
for (const test of fixtures.routing) {
  const request = {...fixtures.base_request, ...test.request_overrides};
  const policy = {...fixtures.policy, ...test.policy_overrides};
  try {
    result.routing[test.name] = {ids: core.selectCandidates(request, fixtures.models, policy).map(model => model.id)};
  } catch (error) {
    if (typeof error.code !== 'string') throw error;
    result.routing[test.name] = {error: error.code};
  }
}
for (const test of fixtures.costs) {
  result.costs[test.name] = core.estimateCost(models.get(test.model_id), test.input_tokens, test.output_tokens);
}
for (const test of fixtures.http_errors) {
  const error = core.normalizeHttpError(test.status);
  result.http_errors[String(test.status)] = Object.fromEntries(
    ['code', 'retryable', 'request_may_have_executed'].map(key => [key, error[key]]));
}
for (const test of fixtures.responses) {
  try {
    const response = core.parseResponse({...fixtures.base_request, ...test.request_overrides}, models.get(test.model_id), test.body);
    result.responses[test.name] = Object.fromEntries(Object.keys(test.expected || response).map(key => [key, response[key] ?? null]));
  } catch (error) {
    if (typeof error.code !== 'string') throw error;
    result.responses[test.name] = {error: error.code};
  }
}
result.input_estimate = core.estimateInputTokens(fixtures.base_request);
for (const test of fixtures.input_estimates || []) {
  result.input_estimates[test.name] = core.estimateInputTokens({...fixtures.base_request, ...test.request_overrides});
}
for (const test of fixtures.invalid_requests || []) {
  try {
    core.selectCandidates({...fixtures.base_request, ...test.request_overrides}, fixtures.models, fixtures.policy);
    result.invalid_requests[test.name] = 'accepted';
  } catch (error) {
    if (typeof error.code !== 'string') throw error;
    result.invalid_requests[test.name] = error.code;
  }
}
process.stdout.write(JSON.stringify(result) + '\n');
