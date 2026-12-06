import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCandidates, estimateCost, estimateInputTokens, normalizeHttpError, parseResponse } from '../dist/index.js';
import { fixtures, code } from './helpers.mjs';
for(const fixture of fixtures.routing)test(`shared routing: ${fixture.name}`,()=>{
 const run=()=>selectCandidates({...fixtures.base_request,...fixture.request_overrides},fixtures.models,{...fixtures.policy,...fixture.policy_overrides}).map(m=>m.id);
 if(fixture.error)assert.throws(run,code(fixture.error));else assert.deepEqual(run(),fixture.expected_ids);
});
for(const fixture of fixtures.costs)test(`shared costs: ${fixture.name}`,()=>assert.equal(estimateCost(fixtures.models.find(m=>m.id===fixture.model_id),fixture.input_tokens,fixture.output_tokens),fixture.expected));
for(const fixture of fixtures.http_errors)test(`shared HTTP: ${fixture.status}`,()=>{
 const error=normalizeHttpError(fixture.status);for(const key of ['code','retryable','request_may_have_executed'])assert.equal(error[key],fixture[key]);
});
for(const fixture of fixtures.responses)test(`shared response: ${fixture.name}`,()=>{
 const run=()=>parseResponse({...fixtures.base_request,...fixture.request_overrides},fixtures.models.find(m=>m.id===fixture.model_id),fixture.body);
 if(fixture.error)assert.throws(run,code(fixture.error));else {const response=run();for(const[key,value]of Object.entries(fixture.expected))assert.deepEqual(response[key],value);}
});
test('shared conservative UTF-8 input estimate',()=>assert.equal(estimateInputTokens(fixtures.base_request),fixtures.input_estimate.expected));
