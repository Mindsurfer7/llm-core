import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSSE, parseProviderStream, OpenAIAdapter, AnthropicAdapter, GoogleAdapter, LLMClient } from '../dist/index.js';
import { request, model, policy, schema, tool, code, collect, byteChunks, streamResponse, sse, openaiEvents } from './helpers.mjs';
test('SSE preserves split UTF-8, comments, multiline data, CR/LF variants',async()=>{
 const frames=await collect(parseSSE(byteChunks(': ping\r\nevent: custom\r\ndata: Привет\r\ndata: 🌊\r\n\r\ndata: next\r\r',1)));
 assert.deepEqual(frames,[{event:'custom',data:'Привет\n🌊'},{event:'message',data:'next'}]);
});
test('SSE rejects truncated lines, invalid UTF-8, frame and total caps',async()=>{
 await assert.rejects(()=>collect(parseSSE(byteChunks('data: {}\n'))),code('protocol'));
 await assert.rejects(()=>collect(parseSSE([new Uint8Array([255])])),code('protocol'));
 await assert.rejects(()=>collect(parseSSE(byteChunks('data: '+'a'.repeat(100)+'\n\n'),{max_frame_bytes:20})),code('protocol'));
 await assert.rejects(()=>collect(parseSSE(byteChunks('data: a\n\ndata: b\n\n'),{max_total_bytes:10})),code('protocol'));
 await assert.rejects(()=>collect(parseSSE(byteChunks('data: a\n\ndata: b\n\n'),{max_events:1})),code('protocol'));
});
test('OpenAI stream fragments, usage and terminal produce complete normalized response',async()=>{
 const events=await collect(parseProviderStream(request(),model(),byteChunks(sse(openaiEvents('Привет 🌊')),1)));
 assert.equal(events.filter(e=>e.type==='text_delta').map(e=>e.text).join(''),'Привет 🌊');
 const end=events.at(-1);assert.equal(end.type,'end');assert.equal(end.response.text,'Привет 🌊');assert.equal(end.response.cost_nanos,16000);assert.equal(end.response.model,'reported-fixture');
});
test('OpenAI stream requires finish and done; rejects identity drift and unexpected choice',async()=>{
 for(const data of [sse(openaiEvents(),false),sse([openaiEvents()[0]]),sse([...openaiEvents(),{model:'different',choices:[]}]),sse([{choices:[{index:1,delta:{content:'x'},finish_reason:'stop'}]}])])
  await assert.rejects(()=>collect(parseProviderStream(request(),model(),byteChunks(data))),code('protocol'));
});
test('fragmented tool stream validates completed args and unknown/duplicate tool IDs',async()=>{
 const events=[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call-a',function:{name:'lookup',arguments:'{"q":'}}]},finish_reason:null}]},
  {choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:'"result"}'}}]},finish_reason:null}]},
  {choices:[{index:0,delta:{},finish_reason:'tool_calls'}]}];
 const result=await collect(parseProviderStream(request({tools:[tool]}),model(),byteChunks(sse(events),2)));
 assert.equal(result.at(-1).response.tool_calls[0].arguments.q,'result');assert.equal(result.filter(e=>e.type==='tool_call_delta').length,2);
 const invalid=structuredClone(events);invalid[1].choices[0].delta.tool_calls[0].function.arguments='0}';
 await assert.rejects(()=>collect(parseProviderStream(request({tools:[tool]}),model(),byteChunks(sse(invalid)))),code('schema'));
});
const claudeFrames=(toolMode=false)=>[
 {type:'message_start',message:{id:'message-a',model:'reported-fixture',role:'assistant',content:[],usage:{input_tokens:10,output_tokens:0}}},
 {type:'content_block_start',index:0,content_block:toolMode?{type:'tool_use',id:'call-a',name:'lookup',input:{}}:{type:'text',text:''}},
 {type:'content_block_delta',index:0,delta:toolMode?{type:'input_json_delta',partial_json:'{"q":"a"}'}:{type:'text_delta',text:'Привет 🌊'}},
 {type:'content_block_stop',index:0},
 {type:'message_delta',delta:{stop_reason:toolMode?'tool_use':'end_turn'},usage:{output_tokens:2}},
 {type:'message_stop'}];
test('Anthropic stream is framed by message lifecycle and cumulative usage',async()=>{
 for(const tools of [false,true]){
  const m=model('anthropic'),r=request(tools?{tools:[tool]}:{}),events=await collect(parseProviderStream(r,m,byteChunks(sse(claudeFrames(tools),false),1)));
  const response=events.at(-1).response;assert.equal(response.cost_nanos,16000);assert.equal(response.finish_reason,tools?'tool_calls':'stop');
  if(tools)assert.equal(response.tool_calls[0].arguments.q,'a');else assert.equal(response.text,'Привет 🌊');
 }
});
test('Anthropic stream rejects missing message_stop and malformed block sequencing',async()=>{
 const frames=claudeFrames();await assert.rejects(()=>collect(parseProviderStream(request(),model('anthropic'),byteChunks(sse(frames.slice(0,-1),false)))),code('protocol'));
 const invalid=claudeFrames();invalid.splice(3,1);await assert.rejects(()=>collect(parseProviderStream(request(),model('anthropic'),byteChunks(sse(invalid,false)))),code('protocol'));
});
test('Google stream includes reasoning in usage and preserves function signatures',async()=>{
 const m=model('google'),frames=[{modelVersion:'reported-fixture',candidates:[{index:0,content:{role:'model',parts:[{text:'Hello'}]}}]},
  {candidates:[{index:0,content:{role:'model',parts:[{text:' 🌊'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:2,thoughtsTokenCount:3,totalTokenCount:15}}];
 const events=await collect(parseProviderStream(request(),m,byteChunks(sse(frames,false),1)));const result=events.at(-1).response;
 assert.equal(result.text,'Hello 🌊');assert.equal(result.usage.output_tokens,5);assert.equal(result.cost_nanos,25000);
 const toolFrames=[{modelVersion:'reported-fixture',candidates:[{index:0,content:{role:'model',parts:[{functionCall:{name:'lookup',args:{q:'a'},id:'call-a'},thoughtSignature:'opaque'}]},finishReason:'STOP'}]}];
 const toolEvents=await collect(parseProviderStream(request({tools:[tool]}),m,byteChunks(sse(toolFrames,false))));assert.equal(toolEvents.at(-1).response.tool_calls[0].provider_data.google.thought_signature,'opaque');
});
test('Google stream fails on unterminated generation and safety returns refusal',async()=>{
 const frames=[{candidates:[{content:{parts:[{text:'partial'}]}}]}];await assert.rejects(()=>collect(parseProviderStream(request(),model('google'),byteChunks(sse(frames,false)))),code('protocol'));
 const events=await collect(parseProviderStream(request(),model('google'),byteChunks(sse([{promptFeedback:{blockReason:'SAFETY'}}],false))));assert.equal(events.at(-1).response.finish_reason,'refusal');
});
test('structured stream never emits successful end for truncated or invalid output',async()=>{
 for(const[text,reason,expected]of [['{"ok":1}','stop','schema'],['{"ok":','length','protocol']]){
  const frames=openaiEvents(text);frames[1].choices[0].finish_reason=reason;const seen=[];
  await assert.rejects(async()=>{for await(const event of parseProviderStream(request({response_schema:schema}),model(),byteChunks(sse(frames))))seen.push(event.type);},code(expected));
  assert.ok(!seen.includes('end'));assert.ok(seen.includes('text_delta'));
 }
});
test('combined tool and response-schema permits tool stage and validates final JSON stage',async()=>{
 const toolFrames=[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call-a',function:{name:'lookup',arguments:'{"q":"a"}'}}]},finish_reason:'tool_calls'}]}];
 const result=await collect(parseProviderStream(request({tools:[tool],response_schema:schema}),model(),byteChunks(sse(toolFrames))));
 assert.equal(result.at(-1).response.finish_reason,'tool_calls');assert.equal(result.at(-1).response.json,undefined);
});
test('all concrete adapters and client expose normalized start/end with offline streams',async()=>{
 const configs=[['openai',OpenAIAdapter,sse(openaiEvents())],['anthropic',AnthropicAdapter,sse(claudeFrames(),false)],['google',GoogleAdapter,sse([{modelVersion:'reported-fixture',candidates:[{index:0,content:{parts:[{text:'hello'}]},finishReason:'STOP'}]}],false)]];
 for(const[provider,Constructor,body]of configs){
  const m=model(provider),adapter=new Constructor({apiKey:'fixture',transport:{request:async()=>streamResponse(body)}});
  const events=await collect(new LLMClient({models:[m],policy:policy([m]),adapters:[adapter]}).stream(request()));
  assert.equal(events[0].type,'start');assert.equal(events.at(-1).type,'end');assert.equal(events.at(-1).response.provider,provider);
 }
});
test('SSE provider duplicate JSON keys fail without terminal success',async()=>{
 const text='data: {"choices":[],"choices":[{"index":0,"delta":{"content":"spoof"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
 await assert.rejects(()=>collect(parseProviderStream(request(),model(),byteChunks(text))),code('protocol'));
});
test('terminal SSE marker cannot hide trailing semantic data; comments remain legal',async()=>{
 const trailing=sse(openaiEvents())+'data: {"choices":[{"delta":{"content":"hidden"}}]}\n\n';
 await assert.rejects(()=>collect(parseProviderStream(request(),model(),byteChunks(trailing))),code('protocol'));
 const good=await collect(parseProviderStream(request(),model(),byteChunks(sse(openaiEvents())+': heartbeat\n\n')));assert.equal(good.at(-1).type,'end');
 const claude=sse(claudeFrames(),false)+sse([{type:'content_block_start',index:1,content_block:{type:'text',text:'hidden'}}],false);
 await assert.rejects(()=>collect(parseProviderStream(request(),model('anthropic'),byteChunks(claude))),code('protocol'));
});
test('Google accepts terminal usage-only metadata and bounds tool index independently of text chunks',async()=>{
 const frames=[...Array.from({length:70},()=>({candidates:[{content:{parts:[{text:'x'}]}}]})),{candidates:[{content:{parts:[{functionCall:{name:'lookup',args:{q:'a'}}}]},finishReason:'STOP'}]},{candidates:[],usageMetadata:{promptTokenCount:10,candidatesTokenCount:2,totalTokenCount:12}}];
 const m=model('google'),adapter=new GoogleAdapter({apiKey:'fixture',transport:{request:async()=>streamResponse(sse(frames,false))}});
 const events=await collect(new LLMClient({models:[m],policy:policy([m]),adapters:[adapter]}).stream(request({tools:[tool]})));
 assert.equal(events.find(e=>e.type==='tool_call_delta').index,0);assert.equal(events.at(-1).response.usage.total_tokens,12);
});
