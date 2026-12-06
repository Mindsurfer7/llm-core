import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMClient, OpenAIAdapter, AnthropicAdapter, LLMError, InMemoryBudgetStore, CircuitBreaker, parseResponse, estimateCost, estimateInputTokens } from '../dist/index.js';
import { request, model, policy, openaiBody, anthropicBody, code, collect, streamResponse, sse, openaiEvents } from './helpers.mjs';
const clientFor=(models,adapters,options={})=>new LLMClient({models,adapters,policy:policy(models),...options});
test('complete uses exactly one configured transport call and keeps credentials out of result/adapter serialization',async()=>{
 const m=model(),seen=[];const adapter=new OpenAIAdapter({apiKey:'synthetic-private-key',transport:{request:async input=>{seen.push(input);return Response.json(openaiBody());}}});
 const result=await clientFor([m],[adapter]).complete(request());assert.equal(result.text,'Hello');assert.equal(result.attempts,1);assert.equal(seen.length,1);
 assert.equal(seen[0].headers.authorization,'Bearer synthetic-private-key');assert.equal(JSON.parse(seen[0].body).store,false);
 assert.ok(!JSON.stringify(adapter).includes('synthetic-private-key'));assert.ok(!JSON.stringify(result).includes('synthetic-private-key'));
});
test('429 safely falls back, 5xx ambiguous does not unless explicitly enabled',async()=>{
 for(const[status,ambiguous,expected]of [[429,false,2],[503,false,1],[503,true,2]]){
  const models=[model(),model('anthropic')];let calls=0;
  const adapters=[new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return new Response('untrusted-provider-body-secret',{status});}}}),new AnthropicAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return Response.json(anthropicBody());}}})];
  const client=clientFor(models,adapters,{policy:policy(models,{retry_ambiguous:ambiguous})});
  if(expected===1)await assert.rejects(()=>client.complete(request()),code('unavailable'));else assert.equal((await client.complete(request())).attempts,2);
  assert.equal(calls,expected);
 }
});
test('auth rejection never rotates models or credentials',async()=>{
 const models=[model(),model('anthropic')];let calls=0;const first=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return new Response('secret',{status:401});}}});
 const second=new AnthropicAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return Response.json(anthropicBody());}}});
 await assert.rejects(()=>clientFor(models,[first,second]).complete(request()),error=>error.code==='auth'&&!JSON.stringify(error).includes('secret'));assert.equal(calls,1);
});
test('hard model pin can only retry the same model within total attempt bound',async()=>{
 const models=[model(),model('anthropic')],calls=[];
 const first=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>{calls.push('openai');return new Response(null,{status:429});}}});
 const second=new AnthropicAdapter({apiKey:'fixture',transport:{request:async()=>{calls.push('anthropic');return Response.json(anthropicBody());}}});
 await assert.rejects(()=>clientFor(models,[first,second]).complete(request({model:'openai'})),code('rate_limit'));assert.deepEqual(calls,['openai','openai','openai']);
});
test('total deadline includes waiting for headers and cancels body after headers',async()=>{
 for(const mode of ['headers','body']){
  let cancelled=false,signal;const adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async input=>{
   signal=input.signal;if(mode==='headers')return new Promise(()=>{});
   return new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancelled=true;}}),{headers:{'content-type':'application/json'}});
  }}});const m=model(),started=performance.now();
  await assert.rejects(()=>clientFor([m],[adapter],{policy:policy([m],{timeout_ms:35,max_attempts:1})}).complete(request()),code('timeout'));
  assert.ok(performance.now()-started<500);assert.equal(signal.aborted,true);if(mode==='body')assert.equal(cancelled,true);
 }
});
test('external cancellation is honored before dispatch and while consuming a stream',async()=>{
 let calls=0,cancelled=false;const controller=new AbortController();controller.abort();
 const m=model(),adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return Response.json(openaiBody());}}});
 await assert.rejects(()=>clientFor([m],[adapter]).complete(request(),{signal:controller.signal}),code('cancelled'));assert.equal(calls,0);
 const during=new AbortController();const a2=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>new Response(new ReadableStream({start(c){c.enqueue(Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n'));},cancel(){cancelled=true;}}),{headers:{'content-type':'text/event-stream'}})}});
 const seen=[];await assert.rejects(async()=>{for await(const event of clientFor([m],[a2]).stream(request(),{signal:during.signal})){seen.push(event.type);if(event.type==='text_delta')during.abort();}},code('cancelled'));
 assert.equal(cancelled,true);assert.ok(seen.includes('text_delta'));
});
test('no replay after semantic stream output even with explicit ambiguous retries',async()=>{
 const models=[model(),model('anthropic')];let fallback=0;
 const first={provider:'openai',complete:async()=>{throw Error('unused');},async *stream(r){yield{type:'start',request_id:r.id,provider:'openai',model:models[0].model};yield{type:'text_delta',text:'partial'};throw new LLMError('unavailable',{retryable:true,request_may_have_executed:true});}};
 const second=new AnthropicAdapter({apiKey:'fixture',transport:{request:async()=>{fallback++;return Response.json(anthropicBody());}}});
 const seen=[];await assert.rejects(async()=>{for await(const event of clientFor(models,[first,second],{policy:policy(models,{retry_ambiguous:true})}).stream(request()))seen.push(event);},code('unavailable'));
 assert.equal(fallback,0);assert.equal(seen.find(e=>e.type==='text_delta').text,'partial');
});
test('stream end is held until validated, and early consumer return closes upstream and settles conservatively',async()=>{
 const m=model(),budget=new InMemoryBudgetStore({'project-fixture':1_000_000});let cancelled=false;
 const adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>streamResponse(sse(openaiEvents()),{onCancel(){cancelled=true;}})}});
 const client=clientFor([m],[adapter],{budget});
 for await(const event of client.stream(request()))if(event.type==='text_delta')break;
 assert.equal(cancelled,true);const state=budget.snapshot('project-fixture');assert.equal(state.reserved_nanos,0);assert.ok(state.spent_nanos>0);
});
test('budget reservations are atomic under concurrency, IDs single-use, settlement idempotent',async()=>{
 const budget=new InMemoryBudgetStore({project:100});const results=await Promise.allSettled([budget.reserve('project','a',70),budget.reserve('project','b',70)]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.code==='budget_exceeded').length,1);
 const reservation=results.find(x=>x.status==='fulfilled').value;await budget.settle(reservation,40,true);await budget.settle(reservation,40,true);
 assert.deepEqual(budget.snapshot('project'),{limit_nanos:100,spent_nanos:40,reserved_nanos:0,available_nanos:60});
 await assert.rejects(()=>budget.reserve('project','a',1),code('invalid_request'));await assert.rejects(()=>budget.settle({...reservation},40,true),code('configuration'));
});
test('definitive rejection releases budget, unknown usage retains admitted liability',async()=>{
 const models=[model(),model('anthropic')],budget=new InMemoryBudgetStore({'project-fixture':1_000_000});
 const adapters=[new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>new Response(null,{status:429})}}),new AnthropicAdapter({apiKey:'fixture',transport:{request:async()=>Response.json(anthropicBody('unknown',{usage:undefined}))}})];
 const req=request();const result=await clientFor(models,adapters,{budget}).complete(req);assert.equal(result.cost_nanos,null);
 assert.equal(budget.snapshot(req.project_id).spent_nanos,estimateCost(models[1],estimateInputTokens(req),req.max_output_tokens));assert.equal(budget.snapshot(req.project_id).reserved_nanos,0);
});
test('known actual cost above ceiling remains charged and prevents later overspend',async()=>{
 const budget=new InMemoryBudgetStore({project:100}),r=await budget.reserve('project','a',50);await budget.settle(r,140,true);
 assert.equal(budget.snapshot('project').spent_nanos,140);await assert.rejects(()=>budget.reserve('project','b',0),code('budget_exceeded'));
});
test('observer failures cannot change execution or expose prompt/output/key/schema',async()=>{
 const seen=[],m=model(),adapter=new OpenAIAdapter({apiKey:'synthetic-provider-secret',transport:{request:async()=>Response.json(openaiBody('private-result'))}});
 const budget=new InMemoryBudgetStore({'project-fixture':1_000_000});const observer=event=>{seen.push(event);throw Error('observer-secret');};
 assert.equal((await clientFor([m],[adapter],{budget,observer}).complete(request({messages:[{role:'user',content:'private-prompt'}]}))).text,'private-result');
 const encoded=JSON.stringify(seen);for(const value of ['private-result','private-prompt','synthetic-provider-secret','observer-secret'])assert.ok(!encoded.includes(value));assert.equal(budget.snapshot('project-fixture').reserved_nanos,0);
});
test('circuit recovers through one half-open probe and excludes caller/auth errors',async()=>{
 let now=0;const breaker=new CircuitBreaker({clock:()=>now,failureThreshold:2,cooldownMs:100,maxEntries:4});
 breaker.acquire('model');breaker.failure('model',new LLMError('auth'));breaker.acquire('model');
 breaker.failure('model',new LLMError('unavailable'));breaker.failure('model',new LLMError('unavailable'));assert.throws(()=>breaker.acquire('model'),code('circuit_open'));
 now=101;breaker.acquire('model');assert.throws(()=>breaker.acquire('model'),code('circuit_open'));breaker.success('model');assert.doesNotThrow(()=>breaker.acquire('model'));
});
test('policy snapshot prevents caller mutation from weakening later dispatch',async()=>{
 const m=model(),p=policy([m]);let calls=0;const adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return Response.json(openaiBody());}}});
 const client=clientFor([m],[adapter],{policy:p});p.allowed_providers=[];m.allowed_classifications=['secret'];assert.equal((await client.complete(request())).text,'Hello');assert.equal(calls,1);
});
test('bounded response bodies reject oversized Content-Length and incremental overflow',async()=>{
 for(const declared of [true,false]){
  let cancelled=false;const adapter=new OpenAIAdapter({apiKey:'fixture',maxResponseBytes:100,maxFrameBytes:50,transport:{request:async()=>new Response(new ReadableStream({start(c){c.enqueue(Buffer.alloc(150,32));},cancel(){cancelled=true;}}),{headers:{'content-type':'application/json',...(declared?{'content-length':'150'}:{})}})}});
  await assert.rejects(()=>adapter.complete(request(),model()),code('protocol'));assert.equal(cancelled,true);
 }
});
test('Retry-After above configured maximum is never shortened into an early retry',async()=>{
 let calls=0;const m=model(),adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>{calls++;return new Response(null,{status:429,headers:{'retry-after':'60'}});}}});
 const client=clientFor([m],[adapter],{policy:policy([m],{max_retry_delay_ms:1000})});
 await assert.rejects(()=>client.complete(request()),error=>error.code==='rate_limit'&&error.retry_after_ms===60000);assert.equal(calls,1);
 await assert.rejects(()=>collect(client.stream(request())),code('rate_limit'));assert.equal(calls,2);
});
test('stalled injected stream next and return cannot defeat total deadline or leak reserved liability',async()=>{
 const m=model(),budget=new InMemoryBudgetStore({'project-fixture':1_000_000});let closed=false;
 const adapter={provider:'openai',complete:async()=>{throw Error('unused');},stream(){return{[Symbol.asyncIterator](){return this;},next(){return new Promise(()=>{});},return(){closed=true;return new Promise(()=>{});}};}};
 const client=clientFor([m],[adapter],{budget,policy:policy([m],{timeout_ms:30,max_attempts:1})}),started=performance.now();
 await assert.rejects(()=>collect(client.stream(request())),code('timeout'));assert.ok(performance.now()-started<500);assert.equal(closed,true);
 assert.equal(budget.snapshot('project-fixture').reserved_nanos,0);assert.ok(budget.snapshot('project-fixture').spent_nanos>0);
});
test('transport strict JSON rejects duplicated envelope fields',async()=>{
 const adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>new Response('{"choices":[],"choices":[{"finish_reason":"stop","message":{"content":"spoof"}}]}',{headers:{'content-type':'application/json'}})}});
 await assert.rejects(()=>adapter.complete(request(),model()),code('protocol'));
});
test('injected adapters cannot understate configured cost or add private public fields',async()=>{
 const m=model(),r=request(),normal=parseResponse(r,m,openaiBody());
 for(const changed of [{...normal,cost_nanos:0},{...normal,private_provider_body:'secret'},{...normal,usage:{...normal.usage,private:'secret'}}]){
  const budget=new InMemoryBudgetStore({'project-fixture':1_000_000});
  const adapter={provider:'openai',complete:async()=>changed,async *stream(){}};
  await assert.rejects(()=>clientFor([m],[adapter],{budget}).complete(r),code('protocol'));
  assert.equal(budget.snapshot(r.project_id).spent_nanos,estimateCost(m,estimateInputTokens(r),r.max_output_tokens));
 }
});
test('injected stream event order, shape and terminal content are validated before yield',async()=>{
 const m=model(),r=request(),normal=parseResponse(r,m,openaiBody()),start={type:'start',request_id:r.id,provider:m.provider,model:m.model};
 for(const events of [[{type:'unknown_event',private_provider_body:'secret'}],[{type:'text_delta',text:'Hello'}],[start,{type:'text_delta',text:'Hello',private:'secret'}],[start,{type:'text_delta',text:'different'}]]){
  const adapter={provider:'openai',complete:async()=>normal,async *stream(){yield*events;yield{type:'end',response:normal};}};const seen=[];
  await assert.rejects(async()=>{for await(const event of clientFor([m],[adapter]).stream(r))seen.push(event);},code('protocol'));
  assert.ok(!JSON.stringify(seen).includes('secret'));assert.ok(!seen.some(e=>e.type==='end'));
 }
});
test('bounded client concurrency is FIFO and queued cancellation never dispatches',async()=>{
 const m=model(),seen=[];let active=0,peak=0;const waits=[];
 const adapter={provider:'openai',async complete(r){seen.push(r.id);active++;peak=Math.max(peak,active);await new Promise(resolve=>waits.push(resolve));active--;return parseResponse(r,m,openaiBody());},async *stream(){}};
 const client=clientFor([m],[adapter],{maxConcurrency:1});
 const first=client.complete(request({id:'first'}));await new Promise(resolve=>setImmediate(resolve));
 const controller=new AbortController();const cancelled=client.complete(request({id:'cancelled'}),{signal:controller.signal});controller.abort();await assert.rejects(()=>cancelled,code('cancelled'));
 const second=client.complete(request({id:'second'}));await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(seen,['first']);waits.shift()();await first;await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(seen,['first','second']);waits.shift()();await second;assert.equal(peak,1);
});
test('queued request deadline includes admission and returning a stream frees its permit',async()=>{
 const m=model();let calls=0;const adapter={provider:'openai',async complete(r){calls++;return parseResponse(r,m,openaiBody());},async *stream(r){yield{type:'start',request_id:r.id,provider:m.provider,model:m.model};yield{type:'text_delta',text:'held'};await new Promise(()=>{});}};
 const client=clientFor([m],[adapter],{maxConcurrency:1,policy:policy([m],{timeout_ms:30,max_attempts:1})});
 const iterator=client.stream(request({id:'holder'}))[Symbol.asyncIterator]();await iterator.next();
 await assert.rejects(()=>client.complete(request({id:'queued'})),error=>error.code==='timeout'&&!error.request_may_have_executed);assert.equal(calls,0);
 await iterator.return();await client.complete(request({id:'released'}));assert.equal(calls,1);
});
test('error body cleanup cannot hold the operation beyond its deadline',async()=>{
 for(const status of [200,429]){
  const adapter=new OpenAIAdapter({apiKey:'fixture',timeoutMs:25,transport:{request:async()=>new Response(new ReadableStream({cancel(){return new Promise(()=>{});}}),{status,headers:{'content-type':'text/plain'}})}}),started=performance.now();
  await assert.rejects(()=>adapter.complete(request(),model()),error=>['protocol','rate_limit','timeout'].includes(error.code));assert.ok(performance.now()-started<250);
 }
});
test('deadline covers asynchronous ledger settlement without duplicate finalization or releasing liability',async()=>{
 const m=model(),r=request(),ledger=new InMemoryBudgetStore({[r.project_id]:1_000_000});let finish,settlements=0;
 const budget={reserve:(...args)=>ledger.reserve(...args),settle:async(...args)=>{settlements++;await new Promise(resolve=>{finish=resolve;});await ledger.settle(...args);}};
 const adapter=new OpenAIAdapter({apiKey:'fixture',transport:{request:async()=>Response.json(openaiBody())}}),started=performance.now();
 await assert.rejects(()=>clientFor([m],[adapter],{budget,policy:policy([m],{timeout_ms:25,max_attempts:1})}).complete(r),code('timeout'));
 assert.ok(performance.now()-started<250);assert.equal(settlements,1);assert.ok(ledger.snapshot(r.project_id).reserved_nanos>0);
 finish();await new Promise(resolve=>setImmediate(resolve));assert.equal(ledger.snapshot(r.project_id).reserved_nanos,0);assert.equal(ledger.snapshot(r.project_id).spent_nanos,16000);
});
