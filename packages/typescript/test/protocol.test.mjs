import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareRequest, parseResponse, selectCandidates, estimateCost, estimateInputTokens, normalizeUsage, OpenAIAdapter, OpenAICompatibleAdapter } from '../dist/index.js';
import { request, model, policy, openaiBody, anthropicBody, googleBody, code, schema, tool } from './helpers.mjs';
test('OpenAI preserves strict schema/tools/reasoning and does not store request',()=>{
 const req=request({response_schema:schema,tools:[tool],tool_choice:'auto',reasoning:'high'}),m=model();
 const prepared=prepareRequest(req,m,{stream:true});assert.equal(prepared.path,'/v1/chat/completions');
 assert.deepEqual(prepared.body.response_format.json_schema.schema,schema);assert.equal(prepared.body.store,false);
 assert.equal(prepared.body.n,1);assert.deepEqual(prepared.body.stream_options,{include_usage:true});assert.equal(prepared.body.reasoning_effort,'high');assert.equal(prepared.body.max_completion_tokens,64);
});
test('Anthropic maps system instructions/tools/schema/effort without flattening conversations',()=>{
 const req=request({messages:[{role:'system',content:'system one'},{role:'system',content:'system two'},{role:'user',content:'question'}],tools:[tool],tool_choice:'required',response_schema:schema,reasoning:'medium'});
 const p=prepareRequest(req,model('anthropic'));assert.equal(p.path,'/v1/messages');assert.equal(p.body.system,'system one\n\nsystem two');
 assert.deepEqual(p.body.tools[0].input_schema,tool.parameters);assert.deepEqual(p.body.tool_choice,{type:'any'});assert.equal(p.body.output_config.effort,'medium');assert.deepEqual(p.body.output_config.format.schema,schema);
});
test('Google fixes endpoint path and maps JSON schema/reasoning/tool choice',()=>{
 const p=prepareRequest(request({tools:[tool],tool_choice:'none',response_schema:schema,reasoning:'low'}),model('google',{model:'test/model:v1'}),{stream:true});
 assert.equal(p.path,'/v1beta/models/test%2Fmodel%3Av1:streamGenerateContent?alt=sse');
 assert.deepEqual(p.body.generationConfig.responseJsonSchema,schema);assert.equal(p.body.generationConfig.thinkingConfig.thinkingLevel,'LOW');assert.equal(p.body.toolConfig.functionCallingConfig.mode,'NONE');
});
test('Google thought signatures survive tool roundtrip and cannot cross providers',()=>{
 const req=request({tools:[tool]}),m=model('google');
 const body=googleBody('',{candidates:[{index:0,finishReason:'STOP',content:{role:'model',parts:[{functionCall:{name:'lookup',args:{q:'a'},id:'call-a'},thoughtSignature:'opaque-signature'}]}}]});
 const result=parseResponse(req,m,body);assert.equal(result.tool_calls[0].provider_data.google.thought_signature,'opaque-signature');
 const continued=request({tools:[tool],messages:[{role:'user',content:'question'},{role:'assistant',content:'',tool_calls:result.tool_calls},{role:'tool',tool_call_id:'call-a',content:'result'}]});
 const p=prepareRequest(continued,m);assert.equal(p.body.contents[1].parts[0].thoughtSignature,'opaque-signature');assert.equal(p.body.contents[2].parts[0].functionResponse.name,'lookup');
 assert.throws(()=>prepareRequest(continued,model('openai')),code('unsupported'));
});
test('Tool output schema rejects unknown tools, duplicate IDs, non-object and wrong type arguments',()=>{
 const req=request({tools:[tool]});const response=calls=>openaiBody('',{choices:[{index:0,finish_reason:'tool_calls',message:{content:null,tool_calls:calls}}]});
 const c={id:'call-a',type:'function',function:{name:'lookup',arguments:'{"q":"a"}'}};
 assert.equal(parseResponse(req,model(),response([c])).tool_calls[0].arguments.q,'a');
 assert.throws(()=>parseResponse(req,model(),response([c,c])),code('schema'));
 assert.throws(()=>parseResponse(req,model(),response([{...c,function:{name:'unknown',arguments:'{}'}}])),code('schema'));
 assert.throws(()=>parseResponse(req,model(),response([{...c,function:{name:'lookup',arguments:'[]'}}])),code('schema'));
 assert.throws(()=>parseResponse(req,model(),response([{...c,function:{name:'lookup',arguments:'{"q":1}'}}])),code('schema'));
});
test('Strict output handles refusal/length and locally validates constraints',()=>{
 const req=request({response_schema:schema});assert.throws(()=>parseResponse(req,model(),openaiBody('{"ok":"yes"}')),code('schema'));
 assert.throws(()=>parseResponse(req,model(),openaiBody('{"ok":true,"extra":1}')),code('schema'));
 assert.throws(()=>parseResponse(req,model(),openaiBody('{',{choices:[{finish_reason:'length',message:{content:'{'}}]})),code('protocol'));
 assert.throws(()=>parseResponse(req,model(),openaiBody('',{choices:[{finish_reason:'stop',message:{refusal:'no',content:null}}]})),code('refusal'));
});
test('usage validates integers, totals, reasoning tokens, and cache uncertainty',()=>{
 assert.throws(()=>parseResponse(request(),model(),openaiBody('x',{usage:{prompt_tokens:-1,completion_tokens:1}})),code('protocol'));
 assert.throws(()=>normalizeUsage('openai',{prompt_tokens:1,completion_tokens:1,total_tokens:3}),code('protocol'));
 assert.deepEqual(normalizeUsage('google',{promptTokenCount:10,toolUsePromptTokenCount:2,candidatesTokenCount:5,thoughtsTokenCount:3,totalTokenCount:20}),{input_tokens:12,output_tokens:8,total_tokens:20});
 const result=parseResponse(request(),model('anthropic'),anthropicBody('x',{usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:5}}));
 assert.equal(result.usage.input_tokens,15);assert.equal(result.usage.total_tokens,17);assert.equal(result.cost_nanos,null);
});
test('unknown reported model/usage stays null in every provider',()=>{
 for(const[provider,raw]of [['openai',openaiBody()],['anthropic',anthropicBody()],['google',googleBody()]]){
  delete raw.model;delete raw.modelVersion;delete raw.usage;delete raw.usageMetadata;const result=parseResponse(request(),model(provider),raw);
  assert.equal(result.model,null);assert.equal(result.cost_nanos,null);assert.deepEqual(result.usage,{input_tokens:null,output_tokens:null,total_tokens:null});
 }
});
test('config rejects duplicates, unknown flags and zero allowlists before dispatch',()=>{
 const m=model();assert.throws(()=>selectCandidates(request(),[m,m],policy([m])),code('configuration'));
 assert.throws(()=>selectCandidates(request(),[m],policy([m],{allow_all:true})),code('configuration'));
 assert.throws(()=>selectCandidates(request(),[m],policy([m],{allowed_models:[]})),code('policy_denied'));
 assert.throws(()=>selectCandidates(request(),[m],policy([m],{routes:{'*':['openai','openai']}})),code('configuration'));
 assert.throws(()=>selectCandidates(request({messages:[],arbitrary_url:'https://example.com'}),[m],policy([m])),code('invalid_request'));
});
test('input estimate is stable under object key order, counts Unicode bytes, and prices reject overflow',()=>{
 const req=request();assert.equal(estimateInputTokens(req),estimateInputTokens({...req,messages:[{content:req.messages[0].content,role:'user'}]}));
 assert.throws(()=>estimateCost(model({}),1,1),code('configuration'));
 assert.throws(()=>estimateCost(model('openai',{input_nanos_per_token:Number.MAX_SAFE_INTEGER}),2,1),code('invalid_request'));
 assert.throws(()=>estimateCost(model(),-1,0),code('invalid_request'));
});
test('invalid JSON schema and external references cannot trigger network resolution',()=>{
 for(const s of [{$ref:'https://example.invalid/schema'},{$dynamicRef:'https://example.invalid/schema'},{type:'made-up'}])assert.throws(()=>prepareRequest(request({response_schema:s}),model()),code('invalid_request'));
 assert.throws(()=>prepareRequest(request({tools:[tool,tool]}),model()),code('invalid_request'));
});
test('secret classification cannot pass pure adapter boundary',()=>assert.throws(()=>prepareRequest(request({data_classification:'secret'}),model('openai',{allowed_classifications:['secret']})),code('policy_denied')));
test('network adapters reject endpoint redirection/custom host without trusted transport',()=>{
 assert.throws(()=>new OpenAIAdapter({apiKey:'synthetic',baseUrl:'https://example.com'}),code('configuration'));
 assert.throws(()=>new OpenAICompatibleAdapter({apiKey:'synthetic',baseUrl:'http://169.254.169.254'}),code('configuration'));
 assert.throws(()=>new OpenAICompatibleAdapter({apiKey:'synthetic',baseUrl:'https://user:secret@example.com',transport:{request:async()=>{}}}),code('configuration'));
 assert.throws(()=>new OpenAICompatibleAdapter({apiKey:'synthetic',baseUrl:'https://example.com'}),code('configuration'));
 assert.doesNotThrow(()=>new OpenAICompatibleAdapter({apiKey:'synthetic',baseUrl:'https://example.invalid',transport:{request:async()=>{}}}));
});

test('duplicate JSON keys and invalid Unicode cannot hide altered structured fields',()=>{
 const req=request({response_schema:schema});
 for(const text of ['{"ok":false,"ok":true}','{"ok":false,"\\u006fk":true}'])assert.throws(()=>parseResponse(req,model(),openaiBody(text)),code('schema'));
 const toolResponse=openaiBody('',{choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'call-a',type:'function',function:{name:'lookup',arguments:'{"q":"a","q":"b"}'}}]}}]});
 assert.throws(()=>parseResponse(request({tools:[tool]}),model(),toolResponse),code('schema'));
 assert.throws(()=>prepareRequest(request({messages:[{role:'user',content:'\ud800'}]}),model()),code('invalid_request'));
});
test('portable request IDs/tool names/counts are rejected before serialization',()=>{
 assert.throws(()=>prepareRequest(request({id:'bad id'}),model()),code('invalid_request'));
 assert.throws(()=>prepareRequest(request({tools:[{...tool,name:'bad.tool'}]}),model()),code('invalid_request'));
 assert.throws(()=>prepareRequest(request({tools:Array.from({length:65},(_,n)=>({...tool,name:'tool_'+n}))}),model()),code('invalid_request'));
 assert.throws(()=>prepareRequest(request({messages:[{role:'user',content:'a'.repeat(1048576)}]}),model()),code('invalid_request'));
});
test('portable generic JSON numeric range is bounded even inside schema/tool arguments',()=>{
 const huge=Number.MAX_SAFE_INTEGER+1;
 assert.throws(()=>prepareRequest(request({response_schema:{type:'number',maximum:huge}}),model()),code('invalid_request'));
 const r=request({tools:[{name:'number_tool',parameters:{type:'object',properties:{n:{type:'number'}}}}]});
 const body=openaiBody('',{choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'call-a',type:'function',function:{name:'number_tool',arguments:'{"n":9007199254740992}'}}]}}]});
 assert.throws(()=>parseResponse(r,model(),body),code('schema'));
});
